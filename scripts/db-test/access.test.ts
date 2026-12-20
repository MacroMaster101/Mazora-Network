/** What each kind of visitor can reach through Supabase's Data API, asked of the real policies. Run by run.ts. */
import { member, sql } from "./support";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

type Outcome = number | "denied";

let alex = "";
let steve = "";
let suspended = "";
let owner = "";
let reference = "";

/** Run one statement as the Data API would, always rolled back. Rows touched, or "denied". */
async function as(userId: string | null, statement: string): Promise<Outcome> {
  const undo = new Error("undo");
  let touched = 0;
  try {
    await sql.begin(async (tx) => {
      const role = userId ? "authenticated" : "anon";
      const claims = userId ? { sub: userId, role, aal: "aal1", session_id: randomUUID() } : { role };
      await tx`select set_config('request.jwt.claims', ${JSON.stringify(claims)}, true)`;
      await tx.unsafe(`set local role ${role}`);
      touched = (await tx.unsafe(statement)).count;
      throw undo;
    });
  } catch (error) {
    if (error === undo) return touched;
    // insufficient_privilege covers both a missing grant and a refused policy.
    if ((error as { code?: string }).code === "42501") return "denied";
    throw error;
  }
  return touched;
}

before(async () => {
  alex = await member();
  steve = await member();
  suspended = await member();
  owner = await member({ role: "owner" });
  reference = `MZ-20260101-${alex.slice(0, 6).toUpperCase()}`;
  await sql`insert into public.orders (user_id, reference, total_amount, status, discord_id) values (${alex}, ${reference}, 5, 'pending', '111111111111111111')`;
  await sql`insert into public.orders (user_id, reference, total_amount, status) values (${suspended}, ${`${reference}S`}, 5, 'pending')`;
  for (const id of [alex, suspended]) {
    await sql`insert into public.notifications (user_id, title, message, category) values (${id}, 'Hi', 'Test', 'security')`;
  }
  await sql`insert into public.security_alerts (user_id, kind) values (${alex}, 'passkey')`;
  await sql`insert into public.role_change_intents (user_id, token, from_role, to_role) values (${alex}, gen_random_uuid(), 'member', 'owner')`;
  await sql`update public.profiles set account_status = 'suspended' where user_id = ${suspended}`;
});
after(() => sql.end());

test("a member reads their own orders and notifications, and nobody else's", async () => {
  const orders = "select id, reference, status from public.orders";
  assert.equal(await as(alex, orders), 1);
  assert.equal(await as(steve, orders), 0);
  assert.equal(await as(null, orders), "denied");
  assert.equal(await as(alex, "select id from public.notifications"), 1);
  assert.equal(await as(steve, "select id from public.notifications"), 0);
});

test("a suspended account reads nothing, its own rows included", async () => {
  assert.equal(await as(suspended, "select id from public.orders"), 0);
  assert.equal(await as(suspended, "select id from public.notifications"), 0);
});

test("the columns 091 adds to orders are closed to members", async () => {
  for (const column of ["delivery_state", "submission_key", "discord_message_id", "ticket_claim_token", "ticket_claimed_until"]) {
    assert.equal(await as(alex, `select ${column} from public.orders`), "denied", column);
  }
});

test("the alert queue and role changes in progress are closed to everyone, staff included", async () => {
  for (const who of [null, alex, owner]) {
    for (const table of ["security_alerts", "role_change_intents"]) {
      assert.equal(await as(who, `select 1 from public.${table}`), "denied", `${table} select`);
      assert.equal(await as(who, `delete from public.${table}`), "denied", `${table} delete`);
    }
  }
  assert.equal(
    await as(alex, `insert into public.role_change_intents (user_id, token, from_role, to_role) values ('${steve}', gen_random_uuid(), 'member', 'member')`),
    "denied",
  );
});

test("nobody can give themselves a role or place an order around the site", async () => {
  for (const who of [null, alex, owner]) {
    assert.equal(await as(who, `update public.profiles set role = 'owner' where user_id = '${alex}'`), "denied");
    const placed = await as(who, `insert into public.orders (user_id, reference, total_amount) values ('${alex}', 'MZ-FAKE', 0)`);
    assert.equal(placed, "denied");
    const edited = await as(who, "update public.orders set status = 'completed'");
    assert.ok(edited === "denied" || edited === 0, `orders update: ${edited}`);
  }
});
