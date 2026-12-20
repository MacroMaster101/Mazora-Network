"use server";

import { randomInt } from "node:crypto";
import sharp from "sharp";
import { eq } from "drizzle-orm";
import { revalidatePath, revalidateTag } from "next/cache";
import { PUBLIC_ROSTER_TAG } from "@/lib/data/accounts";
import { hasActiveSession } from "@/lib/auth";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { throttleAuthAction } from "@/lib/rate-limit";
import { isSupabaseConfigured } from "@/lib/supabase/config";
import { AVATAR_BUCKET, ensureAvatarBucket } from "@/lib/storage/avatar-bucket";
import { cleanUpProfileFiles, lockProfile } from "@/lib/storage/profile-files";
import { syncProfileMetadata } from "@/lib/auth/profile-metadata";
import { getDb, schema } from "@/lib/db/client";
import { SKIN_MAX_BYTES, cropAndCompositeHead, validateSkinBytes } from "@/lib/skins/process";
import { IGN_PATTERN, ignAvailability, linkMinecraftIgn } from "@/lib/minecraft/link";
import { SHARP_INPUT } from "@/lib/image-limits";

/**
 * Setting the Minecraft in-game name on an account.
 *
 * This is deliberately a *self-declared* name, not a verified Mojang account:
 * Mazora supports TLauncher and cracked players, who have no premium account
 * to verify against in the first place. The name drives the skin head avatar
 * (mc-heads.net renders by username) and the player/leaderboard rows.
 *
 * What still protects it: the caller must be signed in, and a name already
 * claimed by another account is refused, so two users cannot hold the same IGN.
 *
 * The old verification-code flow (`minecraft_link_codes` + the plugin endpoint
 * that consumed them) was removed — it was never enabled, and its table is
 * dropped in migration 016.
 */

/** Shape returned to the client for a set Minecraft name. */
export interface MinecraftConnection {
  id: string;
  uuid: string;
  username: string;
  linkedAt: string;
}

export interface MinecraftLinkActionState {
  ok: boolean;
  message?: string;
  enabled: boolean;
  linked?: MinecraftConnection;
}

async function authenticatedUser() {
  if (!isSupabaseConfigured()) return null;
  const supabase = await createSupabaseServerClient();
  if (!supabase) return null;
  const { data, error } = await supabase.auth.getUser();
  if (error || !data.user) return null;
  // Owing the two-step code, or suspended: not signed in (see getSession).
  if (!(await hasActiveSession())) return null;
  return data.user;
}

export async function linkMinecraftUsernameAction(
  _previous: MinecraftLinkActionState,
  formData: FormData,
): Promise<MinecraftLinkActionState> {
  const enabled = isSupabaseConfigured();
  if (!enabled) return { ok: false, enabled: false, message: "Account service unavailable." };

  const user = await authenticatedUser();
  if (!user) return { ok: false, enabled, message: "Sign in to set your Minecraft name." };
  const admin = getSupabaseAdmin();
  if (!admin) return { ok: false, enabled: false, message: "Minecraft names are temporarily unavailable." };

  const username = String(formData.get("username") ?? "").trim();
  if (!IGN_PATTERN.test(username)) {
    return { ok: false, enabled, message: "Minecraft name must be 3–16 letters, numbers, or underscores." };
  }

  // The same "ign-claim" bucket as useMinecraftAvatarAction (lib/actions/avatar),
  // so this twin is no way around it: unthrottled, the two replies below let one
  // account check every IGN and handle, and rename its own handle at will.
  const claimThrottled = await throttleAuthAction("ign-claim", {
    limit: 5,
    windowMs: 60 * 60_000,
    identity: user.id,
  });
  if (claimThrottled) return { ok: false, enabled, message: claimThrottled };

  // Someone else already holds this IGN or handle — refuse rather than let two
  // accounts show the same player identity. Same availability check the
  // registration flow uses, so the two cannot drift.
  const availability = await ignAvailability(admin, username, user.id);
  if (!availability.available) {
    return {
      ok: false,
      enabled,
      message: availability.conflict === "ign"
        ? `The Minecraft name "${username}" is already used by another Mazora account.`
        : `The website handle "${username}" is already used by another user account.`,
    };
  }

  const linked = await linkMinecraftIgn(user.id, username);
  if (!linked.ok) {
    return {
      ok: false,
      enabled,
      message: "Your Minecraft name could not be saved. That name may already be taken — please try again.",
    };
  }

  await syncProfileMetadata(await createSupabaseServerClient(), user.id);
  await cleanUpProfileFiles(user.id, [linked.previousAvatarUrl]);

  revalidatePath("/dashboard", "layout");
  revalidatePath("/dashboard/settings");
  // The "layout" scope matters: /admin/account alone leaves the admin shell's
  // header and sidebar — which render the avatar — serving their cached copy.
  revalidatePath("/admin", "layout");
  revalidatePath("/admin/account");
  revalidateTag(PUBLIC_ROSTER_TAG);

  return {
    ok: true,
    enabled,
    linked: {
      id: linked.linkId ?? user.id,
      uuid: linked.uuid,
      username,
      linkedAt: new Date().toISOString(),
    },
    message: `Minecraft name set to ${username}.`,
  };
}

/** Shape returned to the client for a skin-upload attempt. */
export interface SkinUploadActionState {
  ok: boolean;
  message?: string;
}

/**
 * Uploads a real Minecraft skin file and sets its processed head as both the
 * account's profile photo and its public player-facing head icon.
 *
 * Requires an existing linked Minecraft account: there is no player identity
 * to attach a skin to otherwise, and the UI does not offer this option
 * before an IGN is linked (see ProfileAvatarEditor).
 */
export async function uploadMinecraftSkinAction(
  _previous: SkinUploadActionState,
  formData: FormData,
): Promise<SkinUploadActionState> {
  const user = await authenticatedUser();
  if (!user) return { ok: false, message: "Sign in to upload a skin." };

  /*
    The heaviest authenticated endpoint on the site: three sharp pipelines
    (extract, composite, resize) plus two storage uploads and a list+remove
    sweep, all per call and previously unbounded.
  */
  const throttled = await throttleAuthAction("media-upload", {
    limit: 10,
    windowMs: 10 * 60_000,
    identity: user.id,
  });
  if (throttled) return { ok: false, message: throttled };

  const admin = getSupabaseAdmin();
  if (!admin) return { ok: false, message: "Skin uploads are temporarily unavailable." };

  const { data: mcAccount } = await admin
    .from("minecraft_accounts")
    .select("id")
    .eq("user_id", user.id)
    .maybeSingle();
  if (!mcAccount) {
    return { ok: false, message: "Link your Minecraft IGN before uploading a skin." };
  }

  const file = formData.get("skin");
  if (!(file instanceof File) || file.size === 0) {
    return { ok: false, message: "Choose a skin file to upload." };
  }
  if (file.size > SKIN_MAX_BYTES) {
    return { ok: false, message: "Skin file must be 512 KB or smaller." };
  }

  const bytes = new Uint8Array(await file.arrayBuffer());
  const validated = validateSkinBytes(bytes);
  if (!validated.ok) {
    return { ok: false, message: validated.message };
  }

  if (!(await ensureAvatarBucket())) {
    return { ok: false, message: "Skin storage is temporarily unavailable." };
  }

  const skinUnprocessable: SkinUploadActionState = {
    ok: false,
    message: "That skin file could not be processed. Try downloading it again.",
  };

  // `validateSkinBytes` only reads the PNG header, so the pixel data can still
  // be corrupt or oversized; sharp throws on either, and that must end the
  // upload rather than escape the action.
  let headBuffer: Buffer;
  try {
    headBuffer = await cropAndCompositeHead(Buffer.from(bytes), validated.format);
  } catch {
    return skinUnprocessable;
  }

  // Re-encode the raw skin to a clean PNG before storing. `validateSkinBytes`
  // above already proved the dimensions and signature, so a lossless sharp
  // round-trip preserves every pixel while discarding any metadata or bytes
  // appended after the image data — the raw skin's Supabase URL is public and
  // directly fetchable, so what is stored is what could be served. If sharp
  // cannot round-trip it the upload is refused: storing the original would
  // keep exactly the appended bytes this step exists to remove.
  let rawBytes: Uint8Array;
  try {
    rawBytes = new Uint8Array(await sharp(bytes, SHARP_INPUT).png().toBuffer());
  } catch {
    return skinUnprocessable;
  }

  // Digits only: the raw file is found from the head's name (minecraft/skin.ts).
  // Three random ones keep two uploads in the same millisecond apart.
  const timestamp = `${Date.now()}${String(randomInt(1000)).padStart(3, "0")}`;
  const rawPath = `${user.id}/skin-raw-${timestamp}.png`;
  const headPath = `${user.id}/skin-head-${timestamp}.png`;

  const { error: rawUploadError } = await admin.storage.from(AVATAR_BUCKET).upload(rawPath, rawBytes, {
    contentType: "image/png",
    cacheControl: "3600",
    upsert: false,
  });
  if (rawUploadError) return { ok: false, message: "The skin could not be uploaded. Please try again." };

  const { error: headUploadError } = await admin.storage.from(AVATAR_BUCKET).upload(headPath, headBuffer, {
    contentType: "image/png",
    cacheControl: "3600",
    upsert: false,
  });
  if (headUploadError) {
    const { error: removeError } = await admin.storage.from(AVATAR_BUCKET).remove([rawPath]);
    if (removeError) console.error("A failed skin upload could not be removed", removeError);
    return { ok: false, message: "The skin could not be processed. Please try again." };
  }

  const { data: rawPublicUrl } = admin.storage.from(AVATAR_BUCKET).getPublicUrl(rawPath);
  const { data: headPublicUrl } = admin.storage.from(AVATAR_BUCKET).getPublicUrl(headPath);
  const uploaded = [headPublicUrl.publicUrl, rawPublicUrl.publicUrl];

  // Both rows together, so two uploads at once cannot leave the profile on one
  // skin and the player record on the other.
  let replaced: (string | null)[] | null = null;
  try {
    replaced = (await getDb()?.transaction(async (tx) => {
      const profile = await lockProfile(tx, user.id);
      const [link] = await tx
        .select({ head: schema.minecraftAccounts.skinHeadUrl, raw: schema.minecraftAccounts.rawSkinUrl })
        .from(schema.minecraftAccounts)
        .where(eq(schema.minecraftAccounts.userId, user.id))
        .for("update");
      if (!profile || !link) return null;
      const updatedAt = new Date();
      await tx
        .update(schema.minecraftAccounts)
        .set({ skinHeadUrl: headPublicUrl.publicUrl, rawSkinUrl: rawPublicUrl.publicUrl, updatedAt })
        .where(eq(schema.minecraftAccounts.userId, user.id));
      await tx
        .update(schema.profiles)
        .set({ avatarUrl: headPublicUrl.publicUrl, updatedAt })
        .where(eq(schema.profiles.userId, user.id));
      return [link.head, link.raw, profile.avatarUrl];
    })) ?? null;
  } catch (error) {
    console.error("An uploaded skin could not be saved", error);
  }
  if (!replaced) {
    await cleanUpProfileFiles(user.id, uploaded);
    return { ok: false, message: "The skin could not be saved. Please try again." };
  }

  await syncProfileMetadata(await createSupabaseServerClient(), user.id);
  await cleanUpProfileFiles(user.id, replaced);

  revalidatePath("/dashboard", "layout");
  revalidatePath("/dashboard/settings");
  revalidatePath("/admin", "layout");
  revalidatePath("/admin/account");
  revalidatePath("/players", "layout");
  revalidateTag(PUBLIC_ROSTER_TAG);
  revalidatePath("/leaderboards");

  return { ok: true, message: "Skin uploaded and set as your profile photo." };
}

/**
 * Removes a self-uploaded skin: clears the stored files, the `minecraft_accounts`
 * columns, and — only if the profile's current avatar is actually the uploaded
 * skin, not something the user has since switched to (an upload, Discord photo,
 * or a fresh mc-heads.net lookup) — the profile avatar too.
 *
 * Does not touch the linked Minecraft account itself; that stays connected,
 * this only removes the custom skin layered on top of it.
 */
export async function removeMinecraftSkinAction(
  _previous: SkinUploadActionState,
): Promise<SkinUploadActionState> {
  const user = await authenticatedUser();
  if (!user) return { ok: false, message: "Sign in to remove your skin." };

  const admin = getSupabaseAdmin();
  if (!admin) return { ok: false, message: "Skin management is temporarily unavailable." };

  let removed: (string | null)[] | null;
  try {
    removed = (await getDb()?.transaction(async (tx) => {
      const profile = await lockProfile(tx, user.id);
      const [link] = await tx
        .select({ head: schema.minecraftAccounts.skinHeadUrl, raw: schema.minecraftAccounts.rawSkinUrl })
        .from(schema.minecraftAccounts)
        .where(eq(schema.minecraftAccounts.userId, user.id))
        .for("update");
      if (!link?.head) return null;
      const updatedAt = new Date();
      await tx
        .update(schema.minecraftAccounts)
        .set({ skinHeadUrl: null, rawSkinUrl: null, updatedAt })
        .where(eq(schema.minecraftAccounts.userId, user.id));
      if (profile?.avatarUrl?.includes("/skin-head-")) {
        await tx.update(schema.profiles).set({ avatarUrl: null, updatedAt }).where(eq(schema.profiles.userId, user.id));
      }
      return [link.head, link.raw, profile?.avatarUrl ?? null];
    })) ?? null;
  } catch (error) {
    console.error("An uploaded skin could not be removed", error);
    return { ok: false, message: "The skin could not be removed. Please try again." };
  }
  if (!removed) return { ok: false, message: "No uploaded skin to remove." };

  await syncProfileMetadata(await createSupabaseServerClient(), user.id);
  // The files last: until the rows let go of them they are still being shown.
  await cleanUpProfileFiles(user.id, removed);

  revalidatePath("/dashboard", "layout");
  revalidatePath("/dashboard/settings");
  revalidatePath("/admin", "layout");
  revalidatePath("/admin/account");
  revalidatePath("/players", "layout");
  revalidateTag(PUBLIC_ROSTER_TAG);
  revalidatePath("/leaderboards");

  return { ok: true, message: "Skin removed." };
}
