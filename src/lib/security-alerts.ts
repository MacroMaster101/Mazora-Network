import "server-only";
import { createHash, randomUUID } from "node:crypto";
import { after } from "next/server";
import { sql } from "drizzle-orm";
import { getDb, schema, type Database } from "@/lib/db/client";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { sendEmail, sendEmailWithOutcome, type EmailOutcome } from "@/lib/email/send";
import {
  ALERT_COPY,
  alertLabel,
  buildEmailCodeSignInEmail,
  buildLinkedLoginRemovedEmail,
  buildSecurityAlertEmail,
  isSecurityAlertKind,
  type SecurityAlertItem,
} from "@/lib/email/security-alert-email";
import { resolvePublicOrigin } from "@/lib/site";
import type { User } from "@supabase/supabase-js";
import { savedTimeZone } from "@/lib/time-zone";
import { providerName } from "@/lib/auth/linked-logins-core";

/**
 * Tells a member when a passkey, authenticator app, security key or phone is
 * added to their account, and when an email code finishes a sign-in: a
 * notification in the bell and an email.
 *
 * Migration 079 queues the alerts from triggers on Supabase's own tables, so a
 * method added straight through Supabase's API (with a stolen session, say)
 * is queued exactly like one added on the site. This sends the queue:
 *
 *   - right after the site's own add-a-passkey and set-up-2FA actions;
 *   - on every sign-in (dispatchSignInNotifications), which catches anything
 *     added elsewhere before it is first used here;
 *   - daily from /api/cron/security-alerts, for whatever is left.
 *
 * Each row is leased before anything is sent, with SKIP LOCKED, so two of those
 * running at once cannot both send it. The notification and the email record
 * their own success (migration 091), and only a row with both counts as sent: a
 * failed half is retried later, with a growing delay, and a worker that dies
 * simply lets its lease run out. Resend gets a key per batch of alerts, so an
 * email whose answer was lost is not sent twice.
 * Best-effort throughout: it runs beside sign-ins and must never fail one.
 */

const BATCH = 20;
/** Longer than a run can last, so a lease past it has no worker. */
const LEASE = sql`interval '2 minutes'`;
/** Stop starting on accounts past this, inside the cron's 30s function limit. */
const RUN_BUDGET_MS = 12_000;
/** Retried after 10, 20, 40… minutes, a day at most. The daily job is the last resort. */
const MAX_ATTEMPTS = 10;
/** Sent rows are kept a while for reference, then removed by the daily job. */
const KEEP_SENT_DAYS = 90;

type ClaimedRow = {
  id: string;
  user_id: string;
  kind: string;
  label: string | null;
  created_at: Date | string;
  notified_at: Date | string | null;
  emailed_at: Date | string | null;
};

export interface AlertDelivery {
  /** False when the queue could not be read at all. */
  ok: boolean;
  sent: number;
  /** Not finished this time. They stay queued unless their attempts ran out. */
  failed: number;
  /** There may be more waiting than this run took. */
  more: boolean;
}

/** Send pending alerts, for one account or (from the cron) everyone's. */
export async function deliverSecurityAlerts(userId?: string, budgetMs = RUN_BUDGET_MS): Promise<AlertDelivery> {
  const result: AlertDelivery = { ok: true, sent: 0, failed: 0, more: false };
  const db = getDb();
  if (!db) return { ...result, ok: false };
  const startedAt = Date.now();
  const token = randomUUID();

  let rows: ClaimedRow[];
  try {
    rows = (await db.execute(sql`
      update public.security_alerts
      set claim_token = ${token}::uuid, claimed_until = now() + ${LEASE}, attempts = attempts + 1
      where id in (
        select id from public.security_alerts
        where sent_at is null and gave_up_at is null and next_attempt_at <= now()
          and (claimed_until is null or claimed_until < now())
          ${userId ? sql`and user_id = ${userId}::uuid` : sql``}
        order by created_at
        limit ${BATCH}
        for update skip locked
      )
      returning
        id,
        user_id,
        kind,
        -- Its name now, not when it was queued: the site renames a new passkey
        -- right after Supabase saves it. Falls back once it has been removed.
        coalesce(
          case
            when kind = 'passkey' then (select w.friendly_name from auth.webauthn_credentials w where w.id = source_id)
            when kind in ('totp', 'webauthn', 'phone') then (select f.friendly_name from auth.mfa_factors f where f.id = source_id)
          end,
          label
        ) as label,
        created_at,
        notified_at,
        emailed_at
    `)) as unknown as ClaimedRow[];
  } catch (error) {
    // Most likely migration 079 or 091 is not applied yet.
    console.error("Security alerts could not be claimed", error);
    return { ...result, ok: false };
  }

  const byUser = new Map<string, ClaimedRow[]>();
  for (const row of rows) byUser.set(row.user_id, [...(byUser.get(row.user_id) ?? []), row]);
  result.more = rows.length === BATCH;

  for (const [owner, owned] of byUser) {
    const ids = owned.map((row) => row.id);
    if (Date.now() - startedAt >= budgetMs) {
      // Never started, so it does not count as an attempt.
      await settle(db, token, ids, sql`attempts = greatest(attempts - 1, 0)`);
      result.more = true;
      continue;
    }
    owned.sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime());
    // A kind this version does not know has nothing to say, so it is closed.
    const known = owned.filter((row) => isSecurityAlertKind(row.kind));
    const done = known.length === 0 || (await notifyOwner(db, token, owner, known));
    const settled = await settle(
      db,
      token,
      ids,
      done
        ? sql`sent_at = now()`
        : sql`next_attempt_at = now() + least(interval '5 minutes' * power(2, attempts), interval '24 hours'),
              gave_up_at = case when attempts >= ${MAX_ATTEMPTS} then now() end`,
    );
    if (done && settled) result.sent += ids.length;
    else result.failed += ids.length;
  }
  return result;
}

const idList = (ids: string[]) => sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `);

/** End the lease, recording how it went. Left alone, it runs out and the rows are retried. */
async function settle(db: Database, token: string, ids: string[], outcome: ReturnType<typeof sql>): Promise<boolean> {
  try {
    await db.execute(sql`
      update public.security_alerts set ${outcome}, claim_token = null, claimed_until = null
      where claim_token = ${token}::uuid and id in (${idList(ids)})`);
    return true;
  } catch (error) {
    console.error("A security alert's outcome could not be recorded", error);
    return false;
  }
}

/** Alerts whose attempts ran out: nobody was told, so someone should look. */
export async function countAbandonedSecurityAlerts(): Promise<number> {
  const db = getDb();
  if (!db) return 0;
  const [row] = (await db.execute(
    sql`select count(*)::int as n from public.security_alerts where gave_up_at is not null`,
  )) as unknown as { n: number }[];
  return row?.n ?? 0;
}

/** Run the delivery after the response, so it never slows the action that queued it. */
export function scheduleSecurityAlerts(userId: string | null | undefined): void {
  if (!userId) return;
  try {
    after(() => deliverSecurityAlerts(userId).then(() => undefined));
  } catch {
    // Outside a request (scripts, tests): just start it.
    void deliverSecurityAlerts(userId);
  }
}

/** Remove alerts sent, or given up on, long ago. Called by the daily job. */
export async function pruneSentSecurityAlerts(): Promise<number> {
  const db = getDb();
  if (!db) return 0;
  try {
    const removed = (await db.execute(sql`
      delete from public.security_alerts
      where coalesce(sent_at, gave_up_at) < now() - make_interval(days => ${KEEP_SENT_DAYS})
      returning id
    `)) as unknown as Array<{ id: string }>;
    return removed?.length ?? 0;
  } catch (error) {
    console.error("Old security alerts could not be removed", error);
    return 0;
  }
}

/** The name to greet the member by, from whatever their sign-in provider gave. */
function displayNameOf(meta: Record<string, unknown> | undefined): string | null {
  const m = meta ?? {};
  return (
    (typeof m.display_name === "string" && m.display_name) ||
    (typeof m.full_name === "string" && m.full_name) ||
    (typeof m.name === "string" && m.name) ||
    null
  );
}

/**
 * An email code just finished a sign-in: a notification in the bell and an
 * email, after the response so the sign-in is never slowed or failed by it.
 */
export function scheduleEmailCodeSignInAlert(user: Pick<User, "id" | "email" | "user_metadata">): void {
  const at = new Date();
  const run = () => notifyEmailCodeSignIn(user, at);
  try {
    after(run);
  } catch {
    void run();
  }
}

async function notifyEmailCodeSignIn(user: Pick<User, "id" | "email" | "user_metadata">, at: Date): Promise<void> {
  const db = getDb();
  if (db) {
    try {
      await db.insert(schema.notifications).values({
        userId: user.id,
        title: "Signed in with an email code",
        message: "An email code was used to finish signing in. If this wasn't you, change your password and turn off email codes in Settings.",
        category: "security",
        href: "/dashboard/settings#two-step",
      });
    } catch (error) {
      console.error("Email-code sign-in notification failed", error);
    }
  }

  if (!user.email) return;
  try {
    const mail = buildEmailCodeSignInEmail({
      name: displayNameOf(user.user_metadata),
      origin: resolvePublicOrigin(),
      at,
      timeZone: savedTimeZone(user.user_metadata),
    });
    await sendEmail({ to: user.email, ...mail });
  } catch (error) {
    console.error("Email-code sign-in alert email failed", error);
  }
}

/**
 * A provider login nobody added through the site was removed and the account
 * signed out everywhere (lib/auth/linked-logins): a notification for the next
 * sign-in and an email now. Best-effort, like the rest of this file.
 */
export async function notifyLinkedLoginRemoved(userId: string, providers: string[]): Promise<void> {
  const at = new Date();
  const names = providers.map(providerName).join(" and ") || "provider";
  const db = getDb();
  if (db) {
    try {
      await db.insert(schema.notifications).values({
        userId,
        title: `Unrecognised ${names} login removed`,
        message:
          "A login was connected to your account without going through the site, so it was removed and you were signed out everywhere. Change your password and check your security settings.",
        category: "security",
        href: "/dashboard/settings",
      });
    } catch (error) {
      console.error("Linked-login removal notification failed", error);
    }
  }

  try {
    const admin = getSupabaseAdmin();
    if (!admin) return;
    const { data, error } = await admin.auth.admin.getUserById(userId);
    const email = data?.user?.email;
    if (error || !email) return;
    const mail = buildLinkedLoginRemovedEmail({
      name: displayNameOf(data.user.user_metadata),
      origin: resolvePublicOrigin(),
      providers,
      at,
      timeZone: savedTimeZone(data.user.user_metadata),
    });
    await sendEmail({ to: email, ...mail });
  } catch (error) {
    console.error("Linked-login removal email failed", error);
  }
}

/** Do whatever half is still outstanding. True once the member has had both. */
async function notifyOwner(db: Database, token: string, userId: string, rows: ClaimedRow[]): Promise<boolean> {
  const unnotified = rows.filter((row) => !row.notified_at);
  let notified = true;
  if (unnotified.length > 0) {
    try {
      // One transaction, so a retry cannot repeat a notification that landed.
      await db.transaction(async (tx) => {
        const marked = (await tx.execute(sql`
          update public.security_alerts set notified_at = now()
          where claim_token = ${token}::uuid and notified_at is null and id in (${idList(unnotified.map((row) => row.id))})
          returning id`)) as unknown as { id: string }[];
        const mine = new Set(marked.map((row) => row.id));
        const items = toItems(unnotified.filter((row) => mine.has(row.id)));
        if (items.length === 0) return;
        await tx.insert(schema.notifications).values(
          items.map((item) => {
            const label = alertLabel(item.label);
            const what = label ? `"${label}"` : ALERT_COPY[item.kind].noun;
            return {
              userId,
              title: ALERT_COPY[item.kind].title,
              message: `${what} was added to your account. If this wasn't you, remove it in Settings and change your password.`,
              category: "security",
              href: item.kind === "passkey" ? "/dashboard/settings#passkeys" : "/dashboard/settings",
            };
          }),
        );
      });
    } catch (error) {
      console.error("Security alert notification failed", error);
      notified = false;
    }
  }

  const unemailed = rows.filter((row) => !row.emailed_at);
  if (unemailed.length === 0) return notified;
  if ((await emailOwner(userId, unemailed)) === "failed") return false;
  try {
    await db.execute(sql`
      update public.security_alerts set emailed_at = now()
      where claim_token = ${token}::uuid and id in (${idList(unemailed.map((row) => row.id))})`);
  } catch (error) {
    console.error("A sent security alert email could not be recorded", error);
    return false;
  }
  return notified;
}

function toItems(rows: ClaimedRow[]): SecurityAlertItem[] {
  return rows.flatMap((row) =>
    isSecurityAlertKind(row.kind) ? [{ kind: row.kind, label: row.label, at: new Date(row.created_at) }] : [],
  );
}

async function emailOwner(userId: string, rows: ClaimedRow[]): Promise<EmailOutcome> {
  try {
    const admin = getSupabaseAdmin();
    if (!admin) return "failed";
    const { data, error } = await admin.auth.admin.getUserById(userId);
    if (error || !data?.user) return "failed";
    const email = data.user.email;
    if (!email) return "skipped";

    const name = displayNameOf(data.user.user_metadata);
    const timeZone = savedTimeZone(data.user.user_metadata);
    const ids = rows.map((row) => row.id).sort().join(",");
    return await sendEmailWithOutcome({
      to: email,
      ...buildSecurityAlertEmail({ name, origin: resolvePublicOrigin(), items: toItems(rows), timeZone }),
      idempotencyKey: `security-alerts-${createHash("sha256").update(ids).digest("hex")}`,
    });
  } catch (error) {
    console.error("Security alert email failed", error);
    return "failed";
  }
}
