/** Gallery scripts, cleanups, role changes and security alerts, against a real database. Run by run.ts. */
import { gate, member, outside, reply, someoneWaits, sql } from "./support";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, beforeEach, test } from "node:test";
import { getDb } from "@/lib/db/client";
import { PERMANENT_AUDIT_ACTIONS } from "@/lib/audit-retention";
import { applyRoleChange, sessionRole, type RoleAuthStore, type RoleChange } from "@/lib/auth/role-change";
import { cleanupExpiredAuditLogs } from "@/lib/data/cleanup-audit-logs";
import { cleanupUnconfirmedAccounts } from "@/lib/data/cleanup-unconfirmed";
import { getArticle, getLatestNews } from "@/lib/data/content";
import { getPatchUpdates } from "@/lib/data/patches";
import { deliverSecurityAlerts } from "@/lib/security-alerts";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { DEMO_GALLERY, deleteSeedRows, findSeedRows, insertSeedRows } from "../lib/demo-gallery";
import { setRoleEverywhere } from "../lib/set-role";

const db = getDb()!;
beforeEach(() => {
  outside.intercept = null;
  outside.emails = [];
  console.error = () => {}; // Failures are provoked on purpose below.
});
after(async () => {
  await sql.end({ timeout: 1 });
  process.exit(); // The app's own pool is never closed.
});

/* ------------------------------------------------------------- 02 gallery */

test("02: the gallery scripts delete only their own demo entries", async () => {
  const uploader = await member();
  const demo = DEMO_GALLERY[0]!;
  await sql.begin((tx) => insertSeedRows(tx));
  // A member's upload that copies a demo entry word for word, and an unrelated one.
  const [copy] = await sql`insert into public.gallery_images (title, image_url, author_name, author_id, status)
    values (${demo.title}, ${demo.imageUrl}, ${demo.authorName}, ${uploader}, 'published') returning id`;
  const [other] = await sql`insert into public.gallery_images (title, image_url, author_id, status)
    values ('My base', 'https://example.com/base.webp', ${uploader}, 'published') returning id`;
  const [seeded] = await findSeedRows(sql);
  await sql`insert into public.gallery_likes (image_id, user_id) values (${copy!.id}, ${uploader}), (${seeded!.id}, ${uploader})`;

  assert.deepEqual(await sql.begin((tx) => deleteSeedRows(tx)), { images: DEMO_GALLERY.length, likes: 1 });
  const left = await sql`select id from public.gallery_images`;
  assert.deepEqual(left.map((row) => row.id).sort(), [copy!.id, other!.id].sort());
  assert.equal((await sql`select 1 from public.gallery_likes`).count, 1);
});

/* ----------------------------------------------------- 03, 13 maintenance */

const LONG_AGO = "2020-01-01T00:00:00Z";

test("03: an account confirmed while the cleanup is deleting it is kept", async () => {
  const racing = await member({ confirmed: false, createdAt: LONG_AGO });
  const abandoned = await member({ confirmed: false, createdAt: "2020-01-02T00:00:00Z" });
  const recent = await member({ confirmed: false });
  const confirmed = await member({ createdAt: LONG_AGO });

  const hold = gate();
  const locked = gate();
  const confirming = sql.begin(async (tx) => {
    await tx`update auth.users set email_confirmed_at = now() where id = ${racing}`;
    locked.open();
    await hold.wait;
  });
  await locked.wait;
  const cleaning = cleanupUnconfirmedAccounts();
  await someoneWaits();
  hold.open();
  await confirming;

  assert.deepEqual(await cleaning, { ok: true, scanned: 2, deleted: 1, skipped: 1, failed: 0, partial: false });
  const left = await sql`select id from auth.users where id in ${sql([racing, abandoned, recent, confirmed])}`;
  assert.deepEqual(left.map((row) => row.id).sort(), [racing, recent, confirmed].sort());
});

test("13: the account cleanup pages past one batch, and one it cannot delete does not stop it", async () => {
  await sql`insert into auth.users (email, created_at)
    select 'old' || n || '@example.com', ${LONG_AGO}::timestamptz from generate_series(1, 230) n`;
  await sql`create function public.refuse_one() returns trigger language plpgsql as $$ begin
    if old.email = 'old7@example.com' then raise exception 'refused'; end if; return old; end $$`;
  await sql`create trigger refuse before delete on auth.users for each row execute function public.refuse_one()`;
  const result = await cleanupUnconfirmedAccounts();
  await sql`drop function public.refuse_one() cascade`;
  assert.equal(result.deleted, 229);
  assert.equal(result.failed, 1);
  assert.equal(result.ok, false, "a failure is not reported as a clean run");
  assert.equal((await cleanupUnconfirmedAccounts()).deleted, 1);
});

test("13: the audit log cleanup works in batches and keeps the permanent entries", async () => {
  const permanent = [...PERMANENT_AUDIT_ACTIONS][0]!;
  await sql`insert into public.audit_logs (action, target_type, created_at)
    select 'made.up', 'test', ${LONG_AGO}::timestamptz from generate_series(1, 5200)`;
  await sql`insert into public.audit_logs (action, target_type, created_at)
    values (${permanent}, 'test', ${LONG_AGO}), ('made.up', 'recent', now())`;
  assert.deepEqual(await cleanupExpiredAuditLogs(), { ok: true, deleted: 5200, partial: false });
  assert.equal((await sql`select 1 from public.audit_logs where target_type = 'test'`).count, 1);
  assert.equal((await sql`select 1 from public.audit_logs where target_type = 'recent'`).count, 1);
});

/* --------------------------------------------------------------- 04 roles */

const realAuth: RoleAuthStore = {
  async read(id) {
    const { data, error } = await getSupabaseAdmin()!.auth.admin.getUserById(id);
    if (error) throw error;
    return (data.user.app_metadata.role as string | undefined) ?? null;
  },
  async write(id, changes) {
    return !(await getSupabaseAdmin()!.auth.admin.updateUserById(id, { app_metadata: changes })).error;
  },
};
const change = (userId: string, from: string, to: string, demotion: boolean): RoleChange => ({
  userId,
  actorId: randomUUID(),
  seen: { auth: from, profile: from },
  to,
  demotion,
  appMetadata: { role: to },
  previousAppMetadata: { role: from },
  audit: { action: "roles.assign", targetType: "user", targetId: userId },
});
async function state(userId: string) {
  const [row] = await sql`select u.raw_app_meta_data->>'role' as auth, p.role as profile,
      (select i.state from public.role_change_intents i where i.user_id = u.id) as intent,
      (select count(*)::int from public.audit_logs a where a.target_id = u.id::text) as audits
    from auth.users u join public.profiles p on p.user_id = u.id where u.id = ${userId}`;
  return { ...row };
}

test("04: a role change lands in both places, with one audit entry", async () => {
  const id = await member();
  assert.equal(await applyRoleChange(db, realAuth, change(id, "member", "moderator", false)), "applied");
  assert.deepEqual(await state(id), { auth: "moderator", profile: "moderator", intent: null, audits: 1 });
});

test("04: a write that landed but timed out counts, because it is read back", async () => {
  const id = await member({ role: "moderator" });
  const timesOut: RoleAuthStore = {
    ...realAuth,
    async write(user, changes) {
      await realAuth.write(user, changes);
      throw new Error("timed out");
    },
  };
  assert.equal(await applyRoleChange(db, timesOut, change(id, "moderator", "member", true)), "applied");
  assert.deepEqual(await state(id), { auth: "member", profile: "member", intent: null, audits: 1 });
});

test("04: a change decided on an out-of-date role writes nothing", async () => {
  const id = await member({ role: "moderator" });
  assert.equal(await applyRoleChange(db, realAuth, change(id, "member", "administrator", false)), "stale");
  assert.deepEqual(await state(id), { auth: "moderator", profile: "moderator", intent: null, audits: 0 });
});

test("04: a refused write is put back, and only then said to be", async () => {
  const id = await member({ role: "moderator" });
  const refuses: RoleAuthStore = { ...realAuth, write: async () => false };
  assert.equal(await applyRoleChange(db, refuses, change(id, "moderator", "member", true)), "reverted");
  assert.deepEqual(await state(id), { auth: "moderator", profile: "moderator", intent: null, audits: 0 });
});

test("04: when Auth goes away mid-change the account is limited, not reported as restored", async () => {
  const id = await member({ role: "administrator" });
  let reads = 0;
  const dies: RoleAuthStore = {
    read: async (user) => {
      if (reads++ > 0) throw new Error("down");
      return realAuth.read(user);
    },
    write: async () => { throw new Error("down"); },
  };
  assert.equal(await applyRoleChange(db, dies, change(id, "administrator", "member", true)), "uncertain");
  assert.equal((await state(id)).intent, "uncertain");
  assert.equal(await sessionRole(db, id, "administrator"), "member", "Auth still says administrator; the session does not");

  // Setting the role again settles it.
  const [now] = await sql`select role from public.profiles where user_id = ${id}`;
  const again = { ...change(id, "administrator", "member", true), seen: { auth: "administrator", profile: now!.role as string } };
  assert.equal(await applyRoleChange(db, realAuth, again), "applied");
  assert.deepEqual(await state(id), { auth: "member", profile: "member", intent: null, audits: 1 });
});

test("04: of two changes to one account at once, one runs and the other is told so", async () => {
  const id = await member();
  const hold = gate();
  const started = gate();
  const slow: RoleAuthStore = {
    ...realAuth,
    async write(user, changes) {
      started.open();
      await hold.wait;
      return realAuth.write(user, changes);
    },
  };
  const first = applyRoleChange(db, slow, change(id, "member", "moderator", false));
  await started.wait;
  assert.equal(await applyRoleChange(db, realAuth, change(id, "member", "administrator", false)), "busy");
  hold.open();
  assert.equal(await first, "applied");
  assert.equal((await state(id)).auth, "moderator");
});

test("04: the role command leaves both records equal, or fails and says what they are", async () => {
  const id = await member();
  let refuseProfile = false;
  // supabase-js reaches tables over REST here, so those calls are answered from the database.
  outside.intercept = async (url, method, body) => {
    if (!url.pathname.startsWith("/rest/v1/")) return;
    if (url.pathname.endsWith("/role_change_intents")) return new Response(null, { status: 204 });
    if (method !== "PATCH") return reply(await sql`select role from public.profiles where user_id = ${id}`);
    if (refuseProfile) return reply([]);
    const { role } = body as { role: string };
    return reply(await sql`update public.profiles set role = ${role} where user_id = ${id} returning user_id`);
  };
  await setRoleEverywhere(getSupabaseAdmin()!, id, "owner");
  assert.deepEqual(await state(id), { auth: "owner", profile: "owner", intent: null, audits: 0 });
  refuseProfile = true;
  await assert.rejects(setRoleEverywhere(getSupabaseAdmin()!, id, "member"), /Both records are back to what they were/);
  assert.equal((await state(id)).auth, "owner");
});

/* -------------------------------------------------------- hidden staff */

test("a staff member hidden from the public is not given their rank on news or patch notes", async () => {
  // The listing and the name lookup go through REST, so those are answered from the database.
  outside.intercept = async (url) => {
    if (url.pathname.endsWith("/news_articles")) return reply(await sql`select * from public.news_articles where status = 'published'`);
    if (url.pathname.endsWith("/profiles")) return reply(await sql`select * from public.profiles`);
  };
  const shown = await member({ role: "administrator" });
  const hidden = await member({ role: "administrator" });
  await sql`update auth.users set raw_app_meta_data = raw_app_meta_data || '{"staff_public": false}' where id = ${hidden}`;
  const roles = async (userId: string) => {
    const [profile] = await sql`select username from public.profiles where user_id = ${userId}`;
    const name = profile!.username as string;
    // One linked to the account, and one found by name alone, as Discord imports are.
    // Both carry the rank they were saved with before this was fixed.
    for (const [slug, author] of [[`linked-${name}`, userId], [`named-${name}`, null]] as const) {
      await sql`insert into public.news_articles (title, slug, content, category, status, publisher_mode, author_id, author_name, author_role)
        values (${slug}, ${slug}, 'Text', 'Patch Notes', 'published', 'author', ${author}, ${name}, 'Administrator')`;
    }
    const listed = (await getLatestNews(50)).filter((one) => one.slug.endsWith(name)).map((one) => one.authorRole);
    const patches = (await getPatchUpdates()).filter((one) => one.version.endsWith(name)).map((one) => one.authorRole);
    const pages = [await getArticle(`linked-${name}`), await getArticle(`named-${name}`)].map((one) => one?.authorRole);
    return { listed, patches, pages };
  };
  assert.deepEqual(await roles(hidden), {
    listed: ["News Publisher", "News Publisher"],
    patches: ["Official Team", "Official Team"],
    pages: ["News Publisher", "News Publisher"],
  });
  assert.deepEqual(await roles(shown), {
    listed: ["Admin", "Admin"],
    patches: ["Administrator", "Administrator"],
    pages: ["Admin", "Admin"],
  });
});

/* -------------------------------------------------------------- 05 alerts */

async function queueAlert(userId: string): Promise<string> {
  const [row] = await sql`insert into public.security_alerts (user_id, kind, label)
    values (${userId}, 'passkey', 'Test key') returning id`;
  return row!.id;
}
const alert = async (id: string) => (await sql`select * from public.security_alerts where id = ${id}`)[0]!;
const bell = async (userId: string) =>
  (await sql`select 1 from public.notifications where user_id = ${userId} and category = 'security'`).count;
const mailDown = (url: URL) => (url.hostname === "api.resend.com" ? new Response("down", { status: 500 }) : undefined);

test("05: a failed email is retried, without repeating the notification", async () => {
  const id = await member();
  const queued = await queueAlert(id);
  outside.intercept = mailDown;
  assert.deepEqual(await deliverSecurityAlerts(id), { ok: true, sent: 0, failed: 1, more: false });
  let row = await alert(queued);
  assert.equal(row.sent_at, null, "not marked sent");
  assert.ok(row.notified_at && !row.emailed_at && row.next_attempt_at > new Date());
  assert.equal(await bell(id), 1);

  outside.intercept = null;
  assert.equal((await deliverSecurityAlerts(id)).sent, 0, "not before its time");
  await sql`update public.security_alerts set next_attempt_at = now() where id = ${queued}`;
  assert.equal((await deliverSecurityAlerts(id)).sent, 1);
  row = await alert(queued);
  assert.ok(row.sent_at && row.emailed_at);
  assert.equal(await bell(id), 1);
  assert.equal(outside.emails.length, 1);
  assert.match(outside.emails[0]!.key!, /^security-alerts-[0-9a-f]{64}$/);
});

test("05: several senders at once send each alert once, and a dead one's lease runs out", async () => {
  const id = await member();
  const queued = [await queueAlert(id), await queueAlert(id)];
  await Promise.all([deliverSecurityAlerts(id), deliverSecurityAlerts(id), deliverSecurityAlerts(id)]);
  assert.equal(await bell(id), 2);
  for (const each of queued) assert.ok((await alert(each)).sent_at);

  const stuck = await queueAlert(id);
  await sql`update public.security_alerts set claim_token = gen_random_uuid(), claimed_until = now() + interval '1 minute' where id = ${stuck}`;
  assert.equal((await deliverSecurityAlerts(id)).sent, 0);
  await sql`update public.security_alerts set claimed_until = now() - interval '1 second' where id = ${stuck}`;
  assert.equal((await deliverSecurityAlerts(id)).sent, 1);
});

test("05: running out of time uses up no attempt; running out of attempts is visible", async () => {
  const id = await member();
  const queued = await queueAlert(id);
  assert.deepEqual(await deliverSecurityAlerts(id, 0), { ok: true, sent: 0, failed: 0, more: true });
  assert.equal((await alert(queued)).attempts, 0);
  await sql`update public.security_alerts set attempts = 9 where id = ${queued}`;
  outside.intercept = mailDown;
  await deliverSecurityAlerts(id);
  const row = await alert(queued);
  assert.ok(row.gave_up_at && !row.sent_at);
});
