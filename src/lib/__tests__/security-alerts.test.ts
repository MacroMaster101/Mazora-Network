import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { alertLabel, alertTime, buildEmailCodeSignInEmail, buildSecurityAlertEmail } from "@/lib/email/security-alert-email";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const migration = read("../../../supabase/migrations/079_security_alerts.sql");
const delivery = read("../security-alerts.ts");

const at = new Date("2026-01-02T14:05:00Z");
const origin = "https://example.com/";

/* ------------------------------------------------------------------ email */

test("one added passkey reads as that passkey, with its name and time", () => {
  const email = buildSecurityAlertEmail({ name: "Steve_42", origin, items: [{ kind: "passkey", label: "Windows Hello", at }] });
  assert.equal(email.subject, "A passkey was added to your Mazora account");
  assert.match(email.text, /^Hi Steve_42,/);
  assert.match(email.text, /A passkey \("Windows Hello"\), Jan 2, 2026, 2:05 PM UTC/);
  assert.match(email.text, /Security settings: https:\/\/example\.com\/dashboard\/settings/);
  assert.match(email.html, /href="https:\/\/example\.com\/dashboard\/settings"/);
  assert.match(email.text, /If it wasn't you/);
});

test("several at once are listed together under one subject", () => {
  const email = buildSecurityAlertEmail({
    name: null,
    origin,
    items: [
      { kind: "totp", label: null, at },
      { kind: "passkey", label: "YubiKey", at },
    ],
  });
  assert.equal(email.subject, "New sign-in methods were added to your Mazora account");
  assert.match(email.text, /^Hi there,/);
  assert.match(email.text, /• An authenticator app, /);
  assert.match(email.text, /• A passkey \("YubiKey"\), /);
});

test("a device name is escaped and shortened: whoever added it chose it", () => {
  const email = buildSecurityAlertEmail({
    name: "<b>Alex</b>",
    origin,
    items: [{ kind: "passkey", label: '<a href="https://example.com">click</a>', at }],
  });
  assert.doesNotMatch(email.html, /<a href="https:\/\/example\.com">/);
  assert.match(email.html, /&lt;a href=&quot;https:\/\/example\.com&quot;&gt;/);
  assert.doesNotMatch(email.html, /<b>Alex<\/b>/);
  assert.equal(alertLabel("x".repeat(80))?.length, 60);
  assert.equal(alertLabel("  spaced \n  name "), "spaced name");
  assert.equal(alertLabel("   "), null);
});

test("times are in the member's saved zone, and in UTC when none is saved or it is not a real zone", () => {
  assert.equal(alertTime(at), "Jan 2, 2026, 2:05 PM UTC");
  assert.equal(alertTime(at, "Asia/Colombo"), "Jan 2, 2026, 7:35 PM GMT+5:30");
  assert.equal(alertTime(at, "Not/A_Zone"), "Jan 2, 2026, 2:05 PM UTC");
  assert.equal(alertTime(at, "<b>"), "Jan 2, 2026, 2:05 PM UTC");
  const mail = buildEmailCodeSignInEmail({ name: null, origin, at, timeZone: "Asia/Colombo", support: null });
  assert.ok(mail.text.includes("7:35 PM GMT+5:30"));
  assert.ok(mail.html.includes("7:35 PM GMT+5:30"));
});

test("alert emails read the zone the member's browser saved", () => {
  const alerts = read("../security-alerts.ts");
  assert.match(alerts, /timeZone: savedTimeZone\(user\.user_metadata\)/);
  assert.match(alerts, /const timeZone = savedTimeZone\(data\.user\.user_metadata\);/);
  assert.match(read("../../components/layout/site-header.tsx"), /\{session && <TimeZoneSync \/>\}/);
});

/* -------------------------------------------------------------- migration */

test("a passkey or verified second step added anywhere is queued, never blocking Supabase", () => {
  assert.match(migration, /after insert on auth\.webauthn_credentials/);
  assert.match(migration, /after insert or update of status on auth\.mfa_factors/);
  // Only when a factor becomes usable, and not for recovery-code rows.
  assert.match(migration, /new\.status::text <> 'verified' or new\.factor_type::text not in \('totp', 'webauthn', 'phone'\)/);
  // `old` is only read on UPDATE: an INSERT has none.
  assert.match(migration, /if tg_op = 'UPDATE' then\s+if old\.status::text = 'verified' then/);
  // A failed insert is swallowed so the passkey or factor is still saved.
  assert.equal(migration.match(/exception when others then/g)?.length, 2);
  assert.equal(migration.match(/security definer\s+set search_path = ''/g)?.length, 2);
});

test("the queue is closed to the Data API", () => {
  assert.match(migration, /alter table public\.security_alerts enable row level security;/);
  assert.match(migration, /revoke all on public\.security_alerts from anon, authenticated;/);
  assert.match(migration, /revoke all on function public\.queue_passkey_alert\(\) from public;/);
  assert.match(migration, /revoke all on function public\.queue_factor_alert\(\) from public;/);
});

/* --------------------------------------------------------------- delivery */

// How the lease, the retries and the two halves behave is run against a real
// database in scripts/db-test/flows.test.ts.
test("an alert is leased before it is sent, and marked sent only afterwards", () => {
  assert.match(delivery, /for update skip locked/);
  assert.ok(delivery.indexOf("set claim_token =") < delivery.indexOf("await notifyOwner("));
  assert.ok(delivery.indexOf("await notifyOwner(") < delivery.indexOf("sent_at = now()"));
});

test("alerts are sent after adding a passkey or app on the site, on sign-in, and daily", () => {
  const passkeys = read("../actions/passkeys.ts");
  const finish = passkeys.slice(passkeys.indexOf("export async function finishPasskeyRegistrationAction"));
  assert.match(finish.slice(0, finish.indexOf("\n}\n")), /scheduleSecurityAlerts\(actor\.user\.id\);/);

  const twoFactor = read("../actions/two-factor.ts");
  const confirm = twoFactor.slice(twoFactor.indexOf("export async function confirmTwoFactorSetupAction"));
  assert.match(confirm.slice(0, confirm.indexOf("\n}\n")), /scheduleSecurityAlerts\(actor\.user\.id\);/);

  const auto = read("../notifications-auto.ts");
  const signIn = auto.slice(auto.indexOf("export async function dispatchSignInNotifications"));
  assert.match(signIn.slice(0, signIn.indexOf("\n}\n")), /scheduleSecurityAlerts\(userId\);/);

  const cron = read("../../app/api/cron/security-alerts/route.ts");
  assert.match(cron, /const denied = cronAuthError\(request\);/);
  assert.match(read("../../../vercel.json"), /"path": "\/api\/cron\/security-alerts"/);
});

test("an email-code sign-in alert says when, what to do, and escapes the name", () => {
  const mail = buildEmailCodeSignInEmail({ name: '<img src=x onerror="alert(1)">', origin, at, support: null });
  assert.equal(mail.subject, "You signed in to Mazora with an email code");
  assert.ok(mail.text.includes(alertTime(at)));
  assert.ok(mail.html.includes(alertTime(at)));
  assert.ok(/turn off email codes/i.test(mail.text), "it must say how to stop it if it wasn't them");
  // The button links to exactly this page on the site's own origin.
  assert.match(mail.html, /href="https:\/\/example\.com\/dashboard\/settings"/);
  assert.ok(!mail.html.includes("<img src=x"));
  assert.ok(/receiving this because/i.test(mail.text));
});

test("every email-code sign-in is reported to its owner", () => {
  assert.match(delivery, /export function scheduleEmailCodeSignInAlert\(/);
  assert.match(delivery, /title: "Signed in with an email code"/);
  assert.match(read("../actions/two-factor.ts"), /scheduleEmailCodeSignInAlert\(pending\.user\)/);
});
