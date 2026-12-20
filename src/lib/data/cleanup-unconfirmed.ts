import "server-only";
import { sql } from "drizzle-orm";
import { getDb } from "@/lib/db/client";
import { UNCONFIRMED_TTL_MS } from "@/lib/cleanup-rules";

/** Accounts read per page. */
const PAGE = 100;
/** Pages per run; the next nightly run carries on with whatever is left. */
const MAX_PAGES = 10;
/** Stop starting deletes past this, inside the cron's 30s function limit. */
const RUN_BUDGET_MS = 20_000;

export interface CleanupResult {
  /** False when the run could not start or any delete failed. */
  ok: boolean;
  scanned: number;
  deleted: number;
  /** No longer eligible by the time it was their turn: confirmed, signed in or gone. */
  skipped: number;
  failed: number;
  /** The run stopped before reaching the end of the backlog. */
  partial: boolean;
  message?: string;
}

/**
 * Delete expired unconfirmed accounts. Each delete fires the
 * `prepare_account_delete` trigger and the ON DELETE CASCADE, so the freed
 * account's profile and Minecraft link (and thus its username + IGN) go with it.
 *
 * The rule is `selectExpiredUnconfirmed` in lib/cleanup-rules.ts, stated here in
 * SQL because it has to hold at the moment of deletion. It used to be checked
 * once, up front, and the accounts then deleted by id through the Auth API, so
 * someone who confirmed their email in between lost the account they had just
 * activated. The API cannot delete conditionally; one DELETE can. Postgres locks
 * the row and checks the rule again against its latest version, so a
 * confirmation either lands first and keeps the account, or finds it gone.
 *
 * There is deliberately no fallback to the Auth API without a database.
 */
export async function cleanupUnconfirmedAccounts(now = Date.now()): Promise<CleanupResult> {
  const result: CleanupResult = { ok: true, scanned: 0, deleted: 0, skipped: 0, failed: 0, partial: false };
  const db = getDb();
  if (!db) return { ...result, ok: false, message: "The database is not connected." };

  const eligible = sql`email_confirmed_at is null and confirmed_at is null
    and last_sign_in_at is null and invited_at is null
    and created_at < ${new Date(now - UNCONFIRMED_TTL_MS).toISOString()}::timestamptz`;
  const startedAt = Date.now();
  // Paged by position, not by re-running the query, so an account that cannot
  // be deleted does not come back on every page and block the ones behind it.
  let after: { id: string; created: string } | null = null;

  for (let page = 0; ; page += 1) {
    if (page >= MAX_PAGES) return { ...result, partial: true };
    const rows = (await db.execute(sql`
      select id::text as id, created_at::text as created from auth.users
      where ${eligible} ${after ? sql`and (created_at, id) > (${after.created}::timestamptz, ${after.id}::uuid)` : sql``}
      order by created_at, id
      limit ${PAGE}`)) as unknown as { id: string; created: string }[];

    for (const user of rows) {
      if (Date.now() - startedAt >= RUN_BUDGET_MS) return { ...result, partial: true };
      result.scanned += 1;
      try {
        const removed = (await db.execute(
          sql`delete from auth.users where id = ${user.id}::uuid and ${eligible} returning id`,
        )) as unknown as unknown[];
        if (removed.length > 0) result.deleted += 1;
        else result.skipped += 1;
      } catch (error) {
        console.error("Failed to reap unconfirmed account", user.id, error);
        result.failed += 1;
        result.ok = false;
        result.message = "Some accounts could not be removed.";
      }
    }

    if (rows.length < PAGE) return result;
    after = rows[rows.length - 1]!;
  }
}
