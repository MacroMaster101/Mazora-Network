/** Orders, tickets, invoices, player names, photos and events, against a real database. Run by run.ts. */
import { gate, member, outside, reply, someoneWaits, sql } from "./support";
import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { after, beforeEach, test } from "node:test";
import { NextResponse } from "next/server";
import { loadServerModule } from "@/lib/__tests__/helpers/server-module";
import { syncProfileMetadata } from "@/lib/auth/profile-metadata";
import { recordOrderDelivery, reserveOrder, type OrderToReserve } from "@/lib/data/order-submission";
import { claimOrderForConfirm, getOrdersForUser, hasOrderAwaitingStaff, recordOrderTicket, releaseOrderClaim } from "@/lib/data/orders";
import { getDb } from "@/lib/db/client";
import { linkMinecraftIgn } from "@/lib/minecraft/link";
import { cleanUpProfileFiles, swapAvatar } from "@/lib/storage/profile-files";
import { getSupabaseAdmin } from "@/lib/supabase/admin";

const db = getDb()!;
beforeEach(() => {
  outside.intercept = null;
  outside.files.clear();
  console.error = () => {}; // Failures are provoked on purpose below.
});
after(async () => {
  await sql.end({ timeout: 1 });
  process.exit(); // The app's own pool is never closed.
});

/* -------------------------------------------------------------- 06 orders */

const BUYER = "111111111111111111";
const fakeId = (digit: number) => String(digit).repeat(18);
const order = (userId: string, submissionKey: string = randomUUID()): OrderToReserve => ({
  userId,
  submissionKey,
  total: 9.5,
  subtotal: 10,
  discount: 0.5,
  creatorCodeId: null,
  creatorCode: null,
  minecraftUsername: "Steve_42",
  discordId: BUYER,
  discordUsername: "steve_42",
  items: [{ name: "Made-up rank", quantity: 1, price: 10 }],
});

test("06: an order is saved before it is sent, and a double submit is one order", async () => {
  const id = await member();
  const key = randomUUID();
  const both = await Promise.all([reserveOrder(db, order(id, key)), reserveOrder(db, order(id, key))]);
  assert.deepEqual(both.map((one) => one.kind).sort(), ["in_progress", "reserved"]);
  const rows = await sql`select o.delivery_state, count(i.id)::int as items from public.orders o
    left join public.order_items i on i.order_id = o.id where o.user_id = ${id} group by o.id`;
  assert.deepEqual(rows.map((row) => ({ ...row })), [{ delivery_state: "pending", items: 1 }]);
  assert.equal((await getOrdersForUser(id)).length, 0, "not in the buyer's history until it was sent");

  const reserved = both.find((one) => one.kind === "reserved");
  assert.ok(reserved?.kind === "reserved");
  await recordOrderDelivery(db, reserved.id, { state: "delivered", messageId: "222222222222222222" });
  assert.deepEqual(await reserveOrder(db, order(id, key)), { kind: "existing", reference: reserved.reference });
  const [mine] = await getOrdersForUser(id);
  assert.equal(mine!.reference, reserved.reference);
  assert.ok(!("deliveryState" in mine!) && !("discordId" in mine!));
});

test("06: a refused order can be sent again; one that may have arrived is not", async () => {
  const id = await member();
  const key = randomUUID();
  const first = await reserveOrder(db, order(id, key));
  assert.ok(first.kind === "reserved");
  await recordOrderDelivery(db, first.id, { state: "rejected" });
  const second = await reserveOrder(db, order(id, key));
  assert.ok(second.kind === "reserved" && second.id !== first.id);
  // Its worker dies. Two minutes later the buyer tries again.
  await sql`update public.orders set created_at = now() - interval '3 minutes' where id = ${second.id}`;
  assert.deepEqual(await reserveOrder(db, order(id, key)), { kind: "existing", reference: second.reference });
  const rows = await sql`select delivery_state from public.orders where user_id = ${id}`;
  assert.deepEqual(rows.map((row) => row.delivery_state), ["uncertain"]);
});

test("06: a reference already in use gets another, and a refused order does not silence the next ping", async () => {
  const id = await member();
  const other = await member();
  const taken = await reserveOrder(db, order(id), () => "MZ-20260101-AAAAAA");
  assert.equal(taken.kind, "reserved");
  const references = ["MZ-20260101-AAAAAA", "MZ-20260101-BBBBBB"];
  const next = await reserveOrder(db, order(other), () => references.shift()!);
  assert.ok(next.kind === "reserved" && next.reference === "MZ-20260101-BBBBBB");

  const owner = { userId: other, discordId: fakeId(3) };
  await recordOrderDelivery(db, next.id, { state: "rejected" });
  assert.equal(await hasOrderAwaitingStaff(owner), false);
  await sql`update public.orders set delivery_state = 'uncertain' where id = ${next.id}`;
  assert.equal(await hasOrderAwaitingStaff(owner), true);
});

/* ------------------------------------------------------------- 07 tickets */

async function placedOrder(): Promise<string> {
  const placed = await reserveOrder(db, order(await member()));
  assert.ok(placed.kind === "reserved");
  await recordOrderDelivery(db, placed.id, { state: "delivered" });
  return placed.reference;
}
const leaseRunsOut = (reference: string) =>
  sql`update public.orders set ticket_claimed_until = now() - interval '1 second' where reference = ${reference}`;
const threePresses = (reference: string) =>
  Promise.all([1, 2, 3].map(() => claimOrderForConfirm(reference, "StaffAlex", true)));

test("07: of several Confirms at once, on a new order or a ticketless one, one may open a ticket", async () => {
  const reference = await placedOrder();
  const presses = await threePresses(reference);
  assert.equal(presses.filter((one) => one === "busy").length, 2);

  // The winner's worker died before recording a channel.
  await leaseRunsOut(reference);
  const retries = await threePresses(reference);
  assert.equal(retries.filter((one) => one === "busy").length, 2);
  const claim = retries.find((one) => one !== null && one !== "busy");
  assert.ok(claim?.retry);

  assert.equal(await recordOrderTicket(reference, randomUUID(), fakeId(4)), false, "someone else's token");
  assert.equal(await recordOrderTicket(reference, claim.token, fakeId(4)), true);
  assert.equal(await claimOrderForConfirm(reference, "StaffAlex", true), null, "it has its ticket");
});

test("07: an order declined while its ticket opens does not get the ticket", async () => {
  const reference = await placedOrder();
  const claim = await claimOrderForConfirm(reference, "StaffAlex", true);
  assert.ok(claim && claim !== "busy");
  await sql`update public.orders set status = 'rejected' where reference = ${reference}`;
  assert.equal(await recordOrderTicket(reference, claim.token, fakeId(4)), false);
  await releaseOrderClaim(reference, claim.token, true);
  assert.equal((await sql`select status from public.orders where reference = ${reference}`)[0]!.status, "rejected");
});

/** The real interactions route, signed requests and all, against a fake Discord. */
function discordRoute() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const staffRole = fakeId(5);
  const dmChannel = "10".repeat(9);
  Object.assign(process.env, {
    DISCORD_APP_PUBLIC_KEY: publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex"),
    DISCORD_BOT_TOKEN: "made-up",
    DISCORD_ORDERS_CHANNEL_ID: fakeId(6),
    DISCORD_GUILD_ID: fakeId(7),
    DISCORD_STORE_TICKETS_CATEGORY_ID: fakeId(8),
    DISCORD_STORE_STAFF_ROLE_ID: staffRole,
  });
  const discord = {
    channels: [] as { id: string; topic: string }[],
    dms: 0,
    edits: [] as string[],
    fail: null as null | "after-create" | "refuse",
  };
  outside.intercept = (url, method, body) => {
    if (url.hostname !== "discord.com") return;
    const path = url.pathname;
    if (path.endsWith("/messages/@original")) {
      discord.edits.push(JSON.stringify(body));
      return reply({});
    }
    if (path.includes("/members/")) return reply({ user: { id: BUYER } });
    if (path.endsWith("/users/@me/channels")) return reply({ id: dmChannel });
    if (path.includes(`/channels/${dmChannel}/`)) {
      discord.dms += 1;
      return reply({});
    }
    if (path.endsWith("/messages")) return reply({ id: "1" });
    if (path.includes("/guilds/") && path.endsWith("/channels")) {
      if (method === "GET") return reply(discord.channels);
      if (discord.fail === "refuse") return reply({ message: "Missing Permissions" }, 403);
      const channel = { id: `${fakeId(9).slice(1)}${discord.channels.length}`, topic: (body as { topic: string }).topic };
      discord.channels.push(channel);
      if (discord.fail === "after-create") throw new Error("timed out");
      return reply(channel);
    }
    throw new Error(`Unexpected Discord request: ${method} ${path}`);
  };

  const work: Promise<unknown>[] = [];
  const route = loadServerModule<{ POST(request: Request): Promise<Response> }>(
    new URL("../../src/app/api/discord/interactions/route.ts", import.meta.url),
    {
      env: process.env as Record<string, string>,
      mocks: { "next/server": { NextResponse, after: (run: () => Promise<unknown>) => work.push(run()) } },
      globals: { fetch: globalThis.fetch, structuredClone },
    },
  );
  const confirm = async (reference: string) => {
    const body = JSON.stringify({
      id: String(Math.floor(Math.random() * 8e17) + 1e17).padEnd(18, "0"),
      type: 3,
      application_id: fakeId(1),
      token: "made-up",
      data: { custom_id: `mzo:confirm:${BUYER}:${reference}` },
      member: { user: { id: fakeId(2), username: "StaffAlex" }, roles: [staffRole] },
      message: { embeds: [{ fields: [{ name: "Minecraft username", value: "Steve_42" }, { name: "Order total", value: "$9.50" }] }] },
    });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const response = await route.POST(new Request("https://example.com/api/discord/interactions", {
      method: "POST",
      body,
      headers: {
        "x-signature-timestamp": timestamp,
        "x-signature-ed25519": sign(null, Buffer.from(timestamp + body), privateKey).toString("hex"),
      },
    }));
    assert.equal(response.status, 200);
  };
  return { discord, confirm, settled: () => Promise.all(work) };
}

test("07: simultaneous Confirm presses open one channel and message the buyer once", async () => {
  const reference = await placedOrder();
  const { discord, confirm, settled } = discordRoute();
  await Promise.all([confirm(reference), confirm(reference)]);
  await settled();
  assert.equal(discord.channels.length, 1);
  assert.equal(discord.dms, 1);
  const [row] = await sql`select status, ticket_channel_id, ticket_claim_token from public.orders where reference = ${reference}`;
  assert.deepEqual({ ...row }, { status: "confirmed", ticket_channel_id: discord.channels[0]!.id, ticket_claim_token: null });
});

test("07: a channel Discord made but did not confirm is found again, not made twice", async () => {
  const reference = await placedOrder();
  const { discord, confirm, settled } = discordRoute();
  discord.fail = "after-create";
  await confirm(reference);
  await settled();
  assert.equal(discord.channels.length, 1);
  assert.match(discord.edits.at(-1)!, /Try confirming again/);

  discord.fail = null;
  await confirm(reference);
  await settled();
  assert.equal(discord.channels.length, 1, "the first claim still holds");
  await leaseRunsOut(reference);
  await confirm(reference);
  await settled();
  assert.equal(discord.channels.length, 1);
  const [row] = await sql`select ticket_channel_id from public.orders where reference = ${reference}`;
  assert.equal(row!.ticket_channel_id, discord.channels[0]!.id);
});

test("07: after a clear refusal the next press may try at once", async () => {
  const reference = await placedOrder();
  const { discord, confirm, settled } = discordRoute();
  discord.fail = "refuse";
  await confirm(reference);
  await settled();
  assert.equal(discord.channels.length, 0);
  discord.fail = null;
  await confirm(reference);
  await settled();
  assert.equal(discord.channels.length, 1);
});

/* ------------------------------------------- actions, as a signed-in member */

function action<T>(file: string, userId: string): T {
  return loadServerModule<T>(new URL(`../../src/lib/actions/${file}`, import.meta.url), {
    env: process.env as Record<string, string>,
    globals: { File, FormData, Uint8Array, fetch: globalThis.fetch, structuredClone },
    mocks: {
      "next/cache": { revalidatePath() {}, revalidateTag() {} },
      "@/lib/auth": {
        getSession: async () => ({ username: "StaffAlex", role: "owner" }),
        getSessionUserId: async () => userId,
        hasActiveSession: async () => true,
        getDiscordIdentity: async () => null,
      },
      "@/lib/auth/permissions": { canManageOrders: async () => true },
      "@/lib/rate-limit": { rateLimitShared: async () => ({ ok: true }), accountKey: () => "key", throttleAuthAction: async () => null },
      "@/lib/supabase/config": { isSupabaseConfigured: () => true },
      "@/lib/supabase/server": {
        createSupabaseServerClient: async () => ({
          auth: {
            getUser: async () => ({ data: { user: { id: userId, user_metadata: {} } }, error: null }),
            updateUser: ({ data }: { data: object }) => getSupabaseAdmin()!.auth.admin.updateUserById(userId, { user_metadata: data }),
          },
        }),
      },
      "@/lib/storage/avatar-bucket": { AVATAR_BUCKET: "profile-avatars", ensureAvatarBucket: async () => true },
    },
  });
}

test("08: an invoice and its audit entry are saved together or not at all", async () => {
  const { createStandaloneInvoiceAction } = action<typeof import("@/lib/actions/order-invoices")>("order-invoices.ts", randomUUID());
  const create = (invoiceNo: string) => {
    const form = new FormData();
    form.set("invoiceNo", invoiceNo);
    form.set("buyerName", "Example_Player");
    form.set("items", JSON.stringify([{ productId: null, name: "Made-up rank", quantity: 1, unitPrice: 5, discountPercent: 0 }]));
    return createStandaloneInvoiceAction({ ok: false }, form);
  };
  assert.equal((await create("INV-1")).ok, true);
  const named = await sql`select 1 from public.audit_logs a join public.order_invoices i on i.id::text = a.target_id where i.invoice_no = 'INV-1'`;
  assert.equal(named.count, 1);

  await sql`alter table public.audit_logs add constraint refuse check (action <> 'store.invoice.create') not valid`;
  const failed = await create("INV-2");
  await sql`alter table public.audit_logs drop constraint refuse`;
  assert.equal(failed.ok, false);
  assert.equal((await sql`select 1 from public.order_invoices where invoice_no = 'INV-2'`).count, 0);
  assert.equal((await create("INV-2")).ok, true, "so it can be tried again under the same number");
});

/* ----------------------------------------------- 09 player names, 10 photos */

async function identity(userId: string) {
  const [row] = await sql`select p.username, p.avatar_url, m.minecraft_username, m.minecraft_uuid
    from public.profiles p left join public.minecraft_accounts m on m.user_id = p.user_id where p.user_id = ${userId}`;
  return { ...row } as Record<"username" | "avatar_url" | "minecraft_username" | "minecraft_uuid", string>;
}

test("09: the player link and the profile change together, or neither does", async () => {
  const holder = await member();
  const id = await member();
  assert.equal((await linkMinecraftIgn(holder, "Taken_Name")).ok, true);
  assert.equal((await linkMinecraftIgn(id, "Alex_Builder")).ok, true);
  const before = await identity(id);
  assert.equal((await linkMinecraftIgn(id, "Taken_Name")).ok, false);
  assert.deepEqual(await identity(id), before);

  // Refused for the handle alone: the link, free to take, must not have moved.
  await sql`update public.profiles set username = 'Only_Handle' where user_id = ${holder}`;
  assert.equal((await linkMinecraftIgn(id, "Only_Handle")).ok, false);
  assert.deepEqual(await identity(id), before);

  for (let round = 0; round < 5; round += 1) {
    await Promise.all(["First_Name", "Second_Name", "Third_Name"].map((name) => linkMinecraftIgn(id, name)));
    const now = await identity(id);
    assert.equal(now.username, now.minecraft_username);
    assert.equal(now.minecraft_uuid, `offline:${now.username.toLowerCase()}`);
    assert.ok(now.avatar_url.includes(now.username));
  }
  assert.equal((await linkMinecraftIgn(randomUUID(), "Nobody_Here")).ok, false, "no profile, no link");
});

test("10: several photo uploads at once leave the profile on a photo that exists", async () => {
  const { default: sharp } = await import("sharp");
  const png = await sharp({ create: { width: 4, height: 4, channels: 3, background: "#808080" } }).png().toBuffer();
  const id = await member();
  const { uploadProfileAvatarAction } = action<typeof import("@/lib/actions/avatar")>("avatar.ts", id);
  const upload = () => {
    const form = new FormData();
    form.set("avatar", new File([new Uint8Array(png)], "me.png", { type: "image/png" }));
    return uploadProfileAvatarAction({ ok: false }, form);
  };
  for (let round = 0; round < 4; round += 1) {
    const results = await Promise.all([upload(), upload(), upload()]);
    assert.ok(results.every((one) => one.ok), JSON.stringify(results));
    const { avatar_url: url } = await identity(id);
    assert.deepEqual([...outside.files], [`${id}/${url.split("/").pop()}`], "the saved photo, and only it, is stored");
    const [meta] = await sql`select raw_user_meta_data->>'avatar_url' as url from auth.users where id = ${id}`;
    assert.equal(meta!.url, url);
  }
});

test("10: a photo another request has uploaded but not saved yet survives; an abandoned one goes", async () => {
  const id = await member();
  const url = (name: string) => `https://project.example.com/storage/v1/object/public/profile-avatars/${id}/${name}`;
  const now = Date.now();
  const old = `avatar-${now - 5000}-a.webp`;
  const mine = `avatar-${now - 10}-b.webp`;
  const theirs = `avatar-${now}-c.webp`;
  const abandoned = `avatar-${now - 3 * 86_400_000}-d.webp`;
  for (const name of [old, mine, theirs, abandoned]) outside.files.add(`${id}/${name}`);
  await swapAvatar(id, url(old));
  const swapped = await swapAvatar(id, url(mine));
  assert.equal(swapped!.previous, url(old));
  await cleanUpProfileFiles(id, [swapped!.previous]);
  assert.deepEqual([...outside.files].sort(), [`${id}/${mine}`, `${id}/${theirs}`].sort());
});

test("10: a slow metadata write cannot leave the losing photo behind", async () => {
  const id = await member();
  await swapAvatar(id, "https://example.com/first.webp");
  let changed = false;
  outside.intercept = async (url, method) => {
    if (method !== "PUT" || !url.pathname.includes(id) || changed) return;
    changed = true; // Another request saves a newer photo while this write is on its way.
    await swapAvatar(id, "https://example.com/second.webp");
  };
  await syncProfileMetadata(null, id);
  const [meta] = await sql`select raw_user_meta_data->>'avatar_url' as url from auth.users where id = ${id}`;
  assert.equal(meta!.url, "https://example.com/second.webp");
});

/* -------------------------------------------------------------- 11 events */

test("11: nobody leaves an event in the moment it is being closed", async () => {
  const id = await member();
  const [event] = await sql`insert into public.events (title, slug, description, start_at, end_at, status)
    values ('Made-up event', ${`event-${id.slice(0, 8)}`}, 'Test', now() - interval '1 hour', now() + interval '1 hour', 'upcoming') returning id`;
  const eventId = event!.id as string;
  await sql`insert into public.event_registrations (event_id, user_id) values (${eventId}, ${id})`;
  const { leaveEventAction } = action<typeof import("@/lib/actions/event-registrations")>("event-registrations.ts", id);

  const hold = gate();
  const locked = gate();
  const closing = sql.begin(async (tx) => {
    await tx`update public.events set status = 'completed', end_at = now() - interval '1 minute' where id = ${eventId}`;
    locked.open();
    await hold.wait;
  });
  await locked.wait;
  const leaving = leaveEventAction({ eventId });
  await someoneWaits();
  hold.open();
  await closing;
  assert.equal((await leaving).ok, false);
  assert.equal((await sql`select 1 from public.event_registrations where user_id = ${id}`).count, 1, "the final list is kept");

  await sql`update public.events set status = 'upcoming', end_at = now() + interval '1 hour' where id = ${eventId}`;
  assert.match((await leaveEventAction({ eventId })).message, /left the event/);
  assert.match((await leaveEventAction({ eventId })).message, /weren't registered/);
});
