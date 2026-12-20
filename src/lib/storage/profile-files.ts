import "server-only";
import { eq, sql } from "drizzle-orm";
import { getDb, schema, type Database } from "@/lib/db/client";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { AVATAR_BUCKET } from "@/lib/storage/avatar-bucket";
import { filesToRemove, ownFileName } from "@/lib/storage/avatar-bucket-files";

/**
 * The pictures behind a profile: which one it points at, and clearing away the
 * ones it no longer does.
 *
 * This deliberately lives OUTSIDE any "use server" module: every export of a
 * "use server" file becomes a publicly callable POST endpoint, and these act on
 * an arbitrary `userId`. Callers authenticate first and pass their own id.
 */

type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];

/** Lock a member's profile row, which serialises every change below and in minecraft/link. */
export async function lockProfile(tx: Tx, userId: string): Promise<{ username: string | null; avatarUrl: string | null } | null> {
  const [profile] = await tx
    .select({ username: schema.profiles.username, avatarUrl: schema.profiles.avatarUrl })
    .from(schema.profiles)
    .where(eq(schema.profiles.userId, userId))
    .for("update");
  return profile ?? null;
}

/** Point the profile at a picture. Returns the one it had, or null when it could not be saved. */
export async function swapAvatar(userId: string, url: string | null): Promise<{ previous: string | null } | null> {
  const db = getDb();
  if (!db) return null;
  try {
    return await db.transaction(async (tx) => {
      const profile = await lockProfile(tx, userId);
      if (!profile) return null;
      await tx.update(schema.profiles).set({ avatarUrl: url, updatedAt: new Date() }).where(eq(schema.profiles.userId, userId));
      return { previous: profile.avatarUrl };
    });
  } catch (error) {
    console.error("A profile picture could not be saved", error);
    return null;
  }
}

/** Every file reference on the account right now. */
async function referencedFiles(db: Database, userId: string): Promise<string[]> {
  const rows = (await db.execute(sql`
    select p.avatar_url as a, m.skin_head_url as b, m.raw_skin_url as c
    from (select ${userId}::uuid as user_id) u
    left join public.profiles p on p.user_id = u.user_id
    left join public.minecraft_accounts m on m.user_id = u.user_id`)) as unknown as Record<string, string | null>[];
  return rows.flatMap((row) => Object.values(row)).flatMap((url) => ownFileName(url, userId) ?? []);
}

/**
 * Delete the files behind `replaced` URLs, and any upload abandoned more than a
 * day ago, unless the account still points at them (see filesToRemove). Best
 * effort: a file left behind is picked up by a later call.
 */
export async function cleanUpProfileFiles(userId: string, replaced: (string | null | undefined)[]): Promise<void> {
  const admin = getSupabaseAdmin();
  const db = getDb();
  if (!admin || !db) return;
  try {
    const bucket = admin.storage.from(AVATAR_BUCKET);
    const names: string[] = [];
    for (let page = 0; page < 10; page += 1) {
      const { data, error } = await bucket.list(userId, { limit: 100, offset: page * 100 });
      if (error) throw error;
      names.push(...(data ?? []).map((item) => item.name));
      if ((data ?? []).length < 100) break;
    }
    const doomed = filesToRemove({
      names,
      replaced: replaced.flatMap((url) => ownFileName(url, userId) ?? []),
      // Read last, so a picture saved while this ran counts as in use.
      referenced: await referencedFiles(db, userId),
      now: Date.now(),
    });
    if (doomed.length === 0) return;
    const { error } = await bucket.remove(doomed.map((name) => `${userId}/${name}`));
    if (error) throw error;
  } catch (error) {
    console.error("Old profile pictures could not be removed", userId, error);
  }
}
