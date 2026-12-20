import "server-only";
import { sql } from "drizzle-orm";
import { getDb } from "@/lib/db/client";
import { AUDIT_LOG_TTL_MS, PERMANENT_AUDIT_ACTIONS } from "@/lib/audit-retention";

export interface AuditCleanupResult {
  ok: boolean;
  deleted: number;
  /** The run stopped at its limit; the next one carries on. */
  partial: boolean;
  message?: string;
}

/** Rows one statement deletes, so a backlog never becomes one long, lock-heavy delete. */
const DELETE_BATCH = 5_000;
/** Batches per run; the next run carries on with whatever is left. */
const MAX_BATCHES = 40;
/** Stop starting batches past this, inside the cron's 30s function limit. */
const RUN_BUDGET_MS = 20_000;

/**
 * Deletes audit entries older than the TTL, except the handful of actions that
 * are kept permanently.
 *
 * In batches, oldest first off audit_logs_created_idx, each counted in SQL
 * rather than returning every deleted id to Node. `selectExpiredAuditLogs` in
 * lib/audit-retention.ts states the same rule in a unit-testable form and is
 * the reference for what this must do — the two must not drift.
 *
 * The comparison is `<` so an entry exactly at the cutoff survives, matching
 * the pure rule. The kept actions come from the same module, so adding one
 * there is the only change needed to protect it.
 */
export async function cleanupExpiredAuditLogs(now = Date.now()): Promise<AuditCleanupResult> {
  const db = getDb();
  if (!db) return { ok: false, deleted: 0, partial: false, message: "The database is not connected." };

  const cutoff = new Date(now - AUDIT_LOG_TTL_MS).toISOString();
  const permanent = sql.join([...PERMANENT_AUDIT_ACTIONS].map((action) => sql`${action}`), sql`, `);
  const startedAt = Date.now();
  let deleted = 0;

  try {
    for (let batch = 0; batch < MAX_BATCHES && Date.now() - startedAt < RUN_BUDGET_MS; batch += 1) {
      const [row] = (await db.execute(sql`
        with doomed as (
          select id from public.audit_logs
           where created_at < ${cutoff}::timestamptz and action not in (${permanent})
           order by created_at
           limit ${DELETE_BATCH}
        ), removed as (
          delete from public.audit_logs a using doomed where a.id = doomed.id returning 1
        )
        select count(*)::int as removed from removed`)) as unknown as { removed: number }[];
      const removed = Number(row?.removed ?? 0);
      deleted += removed;
      if (removed < DELETE_BATCH) return { ok: true, deleted, partial: false };
    }
    return { ok: true, deleted, partial: true };
  } catch (error) {
    console.error("Audit log cleanup failed", error);
    return { ok: false, deleted, partial: true, message: "The cleanup could not run." };
  }
}
