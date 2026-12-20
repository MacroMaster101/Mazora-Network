import "server-only";
import { sql } from "drizzle-orm";
import { getDb } from "@/lib/db/client";

/**
 * Which of these accounts are staff hidden from the public (app_metadata
 * staff_public is false), for publicRole's `staffHidden`. If that cannot be
 * read, all of them are: a rank missing for a moment is better than one shown.
 */
export async function hiddenStaffIds(userIds: readonly string[]): Promise<Set<string>> {
  const ids = [...new Set(userIds)];
  if (ids.length === 0) return new Set();
  const db = getDb();
  if (!db) return new Set(ids);
  try {
    const rows = (await db.execute(sql`
      select id from auth.users
      where id in (${sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `)})
        and (raw_app_meta_data -> 'staff_public') = 'false'::jsonb`)) as unknown as { id: string }[];
    return new Set(rows.map((row) => String(row.id)));
  } catch (error) {
    console.error("Hidden staff could not be read", error);
    return new Set(ids);
  }
}
