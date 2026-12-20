import { NextResponse } from "next/server";
import { cronAuthError } from "@/lib/cron-auth";
import { countAbandonedSecurityAlerts, deliverSecurityAlerts, pruneSentSecurityAlerts } from "@/lib/security-alerts";

/** Leaves room in the 30s function for an email already being sent. */
const BUDGET_MS = 12_000;

/**
 * Backstop for "sign-in method added" alerts (migration 079). Most go out at
 * once, from the site's own add-a-passkey / set-up-2FA actions or the next
 * sign-in; this sends whatever was added elsewhere and not yet reported, then
 * removes alerts sent more than 90 days ago.
 *
 * Answers 503 when any could not be sent, so a mail outage shows up as a failed
 * run. Those stay queued; `abandoned` counts the ones that ran out of attempts.
 *
 * Scheduled daily in vercel.json.
 */
export async function GET(request: Request) {
  const denied = cronAuthError(request);
  if (denied) return denied;

  const result = { ok: true, sent: 0, failed: 0, abandoned: 0, pruned: 0 };
  try {
    const startedAt = Date.now();
    let more = true;
    // A batch at a time until the queue is empty, within the function's time.
    while (more && result.ok && Date.now() - startedAt < BUDGET_MS) {
      const batch = await deliverSecurityAlerts(undefined, BUDGET_MS - (Date.now() - startedAt));
      result.ok = batch.ok;
      result.sent += batch.sent;
      result.failed += batch.failed;
      more = batch.more;
    }
    result.abandoned = await countAbandonedSecurityAlerts();
    result.pruned = await pruneSentSecurityAlerts();
    result.ok = result.ok && result.failed === 0;
  } catch (error) {
    console.error("Security alerts cron failed", error);
    result.ok = false;
  }

  return NextResponse.json(result, {
    status: result.ok ? 200 : 503,
    headers: { "Cache-Control": "no-store" },
  });
}
