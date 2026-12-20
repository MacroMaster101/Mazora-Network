import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { eq } from "drizzle-orm";
import { getDb, schema } from "@/lib/db/client";
import { lockProfile } from "@/lib/storage/profile-files";

/** Premium names are 3–16 of [A-Za-z0-9_]; cracked/TLauncher clients use the same rule. */
export const IGN_PATTERN = /^[a-zA-Z0-9_]{3,16}$/;

export type IgnAvailability =
  | { available: true }
  | { available: false; conflict: "ign" | "handle"; userId: string };

/**
 * Escape LIKE/ILIKE wildcards so a name is matched LITERALLY.
 *
 * Usernames allow underscores (`[A-Za-z0-9_]`), and `_` is a single-character
 * wildcard in ILIKE — so an unescaped `ilike("username", "cool_guy")` also
 * matches "coolXguy". That over-match wrongly reports a free name as taken.
 * `%` and `\` cannot appear in a valid username but are escaped too, so the
 * function is safe for any input.
 */
function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

/**
 * Whether `username` is free to claim as BOTH a Minecraft link and a site
 * handle, checked case-insensitively (both unique indexes are effectively
 * case-insensitive). `exceptUserId` excludes the caller's own rows, so
 * re-linking your own name is not treated as a conflict.
 *
 * Returns which namespace collided so the caller can word the message for its
 * own context (registration vs. the dashboard editor).
 */
export async function ignAvailability(
  admin: SupabaseClient,
  username: string,
  exceptUserId?: string,
): Promise<IgnAvailability> {
  const pattern = escapeLike(username);

  const { data: claims } = await admin
    .from("minecraft_accounts")
    .select("user_id")
    .ilike("minecraft_username", pattern);
  if ((claims ?? []).some((row) => String(row.user_id) !== exceptUserId)) {
    const claim = (claims ?? []).find((row) => String(row.user_id) !== exceptUserId);
    return { available: false, conflict: "ign", userId: String(claim?.user_id ?? "") };
  }

  const { data: profile } = await admin
    .from("profiles")
    .select("user_id")
    .ilike("username", pattern)
    .maybeSingle();
  if (profile && String(profile.user_id) !== exceptUserId) {
    return { available: false, conflict: "handle", userId: String(profile.user_id) };
  }

  return { available: true };
}

export interface LinkedIgn {
  ok: boolean;
  avatarUrl: string;
  uuid: string;
  /** The minecraft_accounts row id, or null when nothing was saved. */
  linkId: string | null;
  /** The picture the profile had before, for its file to be cleaned up. */
  previousAvatarUrl: string | null;
}

/**
 * Point a user's Minecraft link and site handle at `username`: upsert the
 * minecraft_accounts row (offline UUID) and set profiles.username + the skin
 * head avatar. Availability must be vetted separately (see ignAvailability) —
 * this performs the writes and reports whether they landed.
 *
 * One transaction, with the profile row locked first. They were two separate
 * requests, so a refused handle left the link already moved to the new name,
 * and two changes at once could leave each half from a different one.
 *
 * Deliberately does NOT touch auth metadata: callers do that afterwards with
 * syncProfileMetadata, since not every one has the user's session.
 */
export async function linkMinecraftIgn(userId: string, username: string): Promise<LinkedIgn> {
  const avatarUrl = `https://mc-heads.net/avatar/${encodeURIComponent(username)}/256`;
  // Offline-mode UUIDs are what a cracked/TLauncher player actually joins with,
  // so the row is keyed the same way rather than inventing a premium UUID. It is
  // rewritten with the name: its unique index is what stops two accounts
  // holding one name.
  const uuid = `offline:${username.toLowerCase()}`;
  const failed = { ok: false, avatarUrl, uuid, linkId: null, previousAvatarUrl: null };

  const db = getDb();
  if (!db) return failed;
  try {
    return await db.transaction(async (tx) => {
      const profile = await lockProfile(tx, userId);
      if (!profile) return failed;

      const now = new Date();
      const [link] = await tx
        .insert(schema.minecraftAccounts)
        .values({ userId, minecraftUuid: uuid, minecraftUsername: username, linkedAt: now, updatedAt: now })
        .onConflictDoUpdate({
          target: schema.minecraftAccounts.userId,
          set: { minecraftUuid: uuid, minecraftUsername: username, updatedAt: now },
        })
        .returning({ id: schema.minecraftAccounts.id });
      if (!link) throw new Error("The Minecraft link returned no row.");
      await tx.update(schema.profiles).set({ username, avatarUrl, updatedAt: now }).where(eq(schema.profiles.userId, userId));

      return { ok: true, avatarUrl, uuid, linkId: link.id, previousAvatarUrl: profile.avatarUrl };
    });
  } catch (error) {
    // A name taken since the check lands here too, with nothing changed.
    console.error("A Minecraft name could not be linked", error);
    return failed;
  }
}
