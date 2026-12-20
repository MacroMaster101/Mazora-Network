import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { eq } from "drizzle-orm";
import { getDb, schema } from "@/lib/db/client";
import { getSupabaseAdmin } from "@/lib/supabase/admin";

/**
 * Copy the saved username and picture into the account's auth metadata, which
 * some surfaces render before the profile is loaded.
 *
 * It copies what the profile holds, not what the caller just wrote, and looks
 * again afterwards: of two changes at once the slower metadata write could
 * otherwise leave the loser's picture there for good. The profile is the
 * record, so a failure here is logged and never fails the change.
 */
export async function syncProfileMetadata(session: SupabaseClient | null, userId: string): Promise<void> {
  const db = getDb();
  if (!db) return;
  try {
    let written: string | null = null;
    for (let round = 0; round < 3; round += 1) {
      const [profile] = await db
        .select({ username: schema.profiles.username, avatar_url: schema.profiles.avatarUrl })
        .from(schema.profiles)
        .where(eq(schema.profiles.userId, userId))
        .limit(1);
      if (!profile) return;
      const current = JSON.stringify(profile);
      if (current === written) return;

      // The member's own session first: that also refreshes their cookie.
      const own = session ? await session.auth.updateUser({ data: profile }) : null;
      if (!own || own.error) {
        const admin = getSupabaseAdmin();
        const fallback = await admin?.auth.admin.updateUserById(userId, { user_metadata: profile });
        if (!fallback || fallback.error) {
          console.error("Account metadata could not be updated", userId, fallback?.error?.message ?? own?.error?.message);
          return;
        }
      }
      written = current;
    }
  } catch (error) {
    console.error("Account metadata could not be updated", userId, error);
  }
}
