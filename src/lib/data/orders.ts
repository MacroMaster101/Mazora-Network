import "server-only";
import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray, not, or, sql } from "drizzle-orm";
import { getDb, schema } from "@/lib/db/client";
import { toDeliveryState, toOrderStatus, type MemberOrder, type OrderStatus, type StoreOrder } from "@/lib/order-status";

/**
 * Store order repositories.
 *
 * Orders are placed through the site and actioned by staff in Discord, so the
 * row here is the durable record of something that also lives as a Discord
 * message. The reference is what ties the two together.
 *
 * Shapes and labels live in "@/lib/order-status" so Client Components can use
 * them without dragging the database client into the browser bundle.
 */

type OrderRow = typeof schema.orders.$inferSelect;
type ItemRow = typeof schema.orderItems.$inferSelect;

function toOrder(row: OrderRow, items: ItemRow[]): StoreOrder {
  return {
    id: row.id,
    reference: row.reference ?? "—",
    status: toOrderStatus(row.status),
    total: Number(row.totalAmount ?? 0),
    // Falling back to totalAmount keeps orders placed before migration 021
    // rendering correctly, with a zero discount.
    subtotal: Number(row.subtotalAmount ?? row.totalAmount ?? 0),
    discount: Number(row.discountAmount ?? 0),
    creatorCode: row.creatorCode,
    minecraftUsername: row.minecraftUsername,
    discordUsername: row.discordUsername,
    discordId: row.discordId,
    notes: row.notes,
    handledBy: row.handledBy,
    handledAt: row.handledAt ? row.handledAt.toISOString() : null,
    ticketChannelId: row.ticketChannelId,
    deliveryState: toDeliveryState(row.deliveryState),
    createdAt: row.createdAt.toISOString(),
    items: items.map((item) => ({
      name: item.productName,
      quantity: item.quantity,
      price: Number(item.price ?? 0),
    })),
  };
}

/**
 * Loads orders and their line items. Items are fetched in one query and grouped
 * in memory rather than per order, so the list does not fan out into N+1
 * queries as order volume grows.
 *
 * The query is scoped with `inArray` rather than filtered in JavaScript: an
 * unfiltered select pulled the whole order_items table into the lambda on every
 * render of a member's own purchases page, which grows without bound and costs
 * far more than the handful of rows actually being displayed.
 */
async function attachItems(rows: OrderRow[]): Promise<StoreOrder[]> {
  const db = getDb();
  if (!db || rows.length === 0) return rows.map((row) => toOrder(row, []));

  const ids = rows.map((row) => row.id);
  const items = await db
    .select()
    .from(schema.orderItems)
    .where(inArray(schema.orderItems.orderId, ids));
  const byOrder = new Map<string, ItemRow[]>();
  for (const item of items) {
    const list = byOrder.get(item.orderId) ?? [];
    list.push(item);
    byOrder.set(item.orderId, list);
  }
  return rows.map((row) => toOrder(row, byOrder.get(row.id) ?? []));
}

/** Closed (completed or rejected) orders the admin board lists, newest first. */
export const CLOSED_ORDERS_LIMIT = 300;
const CLOSED_ORDER_STATUSES = ["completed", "rejected"] as const;

/**
 * The admin board's orders, newest first: every open one (waiting on staff or
 * the buyer, however old) plus the latest CLOSED_ORDERS_LIMIT closed ones, so
 * the board and its line items do not grow with every sale ever made. Admin
 * only — callers must authorize first.
 */
export async function getAllOrders(): Promise<StoreOrder[]> {
  const db = getDb();
  if (!db) return [];
  try {
    const closed = inArray(schema.orders.status, [...CLOSED_ORDER_STATUSES]);
    const [open, recentClosed] = await Promise.all([
      db.select().from(schema.orders).where(not(closed)).orderBy(desc(schema.orders.createdAt)),
      db.select().from(schema.orders).where(closed).orderBy(desc(schema.orders.createdAt)).limit(CLOSED_ORDERS_LIMIT),
    ]);
    const rows = [...open, ...recentClosed].sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
    );
    return await attachItems(rows);
  } catch (error) {
    console.error("Failed to load orders:", error);
    return [];
  }
}

/** One order by its reference (indexed), with its items. Admin only. */
export async function getOrderByReference(reference: string): Promise<StoreOrder | null> {
  const db = getDb();
  if (!db) return null;
  try {
    const rows = await db.select().from(schema.orders).where(eq(schema.orders.reference, reference)).limit(1);
    const [order] = await attachItems(rows);
    return order ?? null;
  } catch (error) {
    console.error("Failed to load an order:", error);
    return null;
  }
}

/**
 * The member-facing shape of an order: no staff handler, ticket channel or
 * Discord id. Built by dropping fields from the full order so a new staff-only
 * field cannot leak by being added to toOrder alone.
 */
function toMemberOrder(order: StoreOrder): MemberOrder {
  const {
    handledBy: _handledBy,
    ticketChannelId: _ticketChannelId,
    discordId: _discordId,
    deliveryState: _deliveryState,
    ...own
  } = order;
  return own;
}

/** Orders staff were told about, or may have been. The rest never left the checkout. */
const REACHED_STAFF = inArray(schema.orders.deliveryState, ["delivered", "uncertain"]);

/** Orders belonging to one account, newest first. For the member's own pages only. */
export async function getOrdersForUser(userId: string): Promise<MemberOrder[]> {
  const db = getDb();
  if (!db) return [];
  try {
    const rows = await db
      .select()
      .from(schema.orders)
      .where(and(eq(schema.orders.userId, userId), REACHED_STAFF))
      .orderBy(desc(schema.orders.createdAt));
    return (await attachItems(rows)).map(toMemberOrder);
  } catch (error) {
    console.error("Failed to load orders for user:", error);
    return [];
  }
}

/**
 * Whether a member already has an order no staff member has decided on yet.
 * The store uses it to ping the staff role once per waiting member rather than
 * once per request: the checkout limit is per Discord id, so one member could
 * otherwise ping the role five times every ten minutes.
 *
 * Only `pending` counts. `awaiting_discord_join` is an order staff already
 * confirmed that is waiting on the buyer to join the server, and a buyer who can
 * reach checkout has joined, so a ping then is what tells staff to confirm it.
 *
 * Matched on the account and on the Discord id, so a second site account linked
 * to the same Discord account does not get a fresh ping. Any failure answers
 * false: a missed ping costs staff an order, an extra one only a notification.
 */
export async function hasOrderAwaitingStaff(owner: { userId: string | null; discordId: string }): Promise<boolean> {
  const db = getDb();
  if (!db || !owner.discordId) return false;
  try {
    const ownedBy = owner.userId
      ? or(eq(schema.orders.userId, owner.userId), eq(schema.orders.discordId, owner.discordId))
      : eq(schema.orders.discordId, owner.discordId);
    const [row] = await db
      .select({ id: schema.orders.id })
      .from(schema.orders)
      .where(and(eq(schema.orders.status, "pending"), REACHED_STAFF, ownedBy))
      .limit(1);
    return Boolean(row);
  } catch (error) {
    console.error("Failed to check for a waiting order:", error);
    return false;
  }
}

/**
 * Strips the direct identifiers from a member's order history ahead of account
 * deletion, keeping the commercial record itself.
 *
 * Migration 020 is named "retain_anonymized_order_history", but all it does is
 * make `orders.user_id` nullable with ON DELETE SET NULL. Nulling the auth id
 * alone anonymises nothing: the row still carried `discord_id` — a permanent
 * third-party identifier — plus `discord_username`, `minecraft_username` and
 * whatever free text the buyer typed into `notes`. The retained record
 * identified the person as well as it ever had, while the deletion UI told them
 * their data was gone.
 *
 * `reference`, the amounts, `status`, `creator_code` and the line items are
 * deliberately kept — reconciliation and chargeback defence are what the
 * retention exists for, and none of them names anybody.
 *
 * Must run BEFORE the auth user is deleted: afterwards `user_id` is already
 * null and these rows can no longer be found.
 */
export async function anonymiseOrdersForUser(userId: string): Promise<boolean> {
  const db = getDb();
  /*
    No database means no order rows exist to carry identifiers, so there is
    nothing to scrub and the caller should not be blocked. Returning false here
    made the two deletion paths disagree again in a new direction: the
    self-service path refused to delete at all, while the admin path — which
    called this inside its own `if (db)` — skipped straight to deleting the auth
    user. Vacuous success is the honest answer.
  */
  if (!db) return true;
  if (!userId) return false;
  try {
    await db
      .update(schema.orders)
      .set({
        discordId: null,
        discordUsername: null,
        minecraftUsername: null,
        notes: null,
        // A Discord channel id can resolve to the buyer's ticket, so it goes
        // with the other identifiers. `handled_by` stays: it names the staff
        // member who actioned the sale, not the buyer, and is kept for
        // staff accountability.
        ticketChannelId: null,
        // As does the staff message, which names them.
        discordMessageId: null,
      })
      .where(eq(schema.orders.userId, userId));
    return true;
  } catch (error) {
    console.error("Failed to anonymise order history before account deletion:", error);
    return false;
  }
}

/** Longer than the Discord route can run, so a claim past it has no worker. */
const TICKET_LEASE = sql`interval '2 minutes'`;

export interface ConfirmClaim {
  /** Proves later writes come from the press that holds the claim. */
  token: string;
  /** An earlier press got this far, so a ticket channel may already exist. */
  retry: boolean;
}

/**
 * Atomically claims an order for confirmation. Null when the click should be
 * ignored entirely; "busy" while another press is still opening the ticket.
 *
 * Confirm is the one decision carrying expensive, buyer-visible side effects —
 * it opens a private ticket channel and DMs the buyer — so it must run at most
 * once per order. Discord buttons carry no nonce and stay clickable forever, so
 * the same signed interaction can arrive twice from a double-click, a client
 * retry, or a replay inside the signature's five-minute freshness window.
 *
 * An order is always claimable while it is still open. `completed` and
 * `rejected` are excluded on purpose — they are terminal, and a stale message
 * must not drag them backwards.
 *
 * `allowTicketlessRetry` additionally re-opens an order that reached
 * `confirmed` but has no ticket channel recorded, so a Discord outage during
 * ticket creation does not strand it with no way for staff to try again. Only
 * one press at a time gets that: the claim holds the order for TICKET_LEASE, and
 * a second press inside it is "busy". Without it two retries both matched and
 * each opened a channel.
 *
 * That allowance MUST be off when no ticket category is configured. In that
 * setup `ticket_channel_id` is never written for any order, so the condition
 * would match forever and every press of Confirm would re-run the flow and DM
 * the buyer again — precisely the duplicate this claim exists to prevent.
 */
export async function claimOrderForConfirm(
  reference: string,
  handledBy: string,
  allowTicketlessRetry: boolean,
): Promise<ConfirmClaim | "busy" | null> {
  const db = getDb();
  if (!db || !reference) return null;
  const token = randomUUID();
  // A database error is thrown: nobody knows then whether it was handled.
  return db.transaction(async (tx) => {
    const [order] = await tx
      .select({
        id: schema.orders.id,
        status: schema.orders.status,
        ticketChannelId: schema.orders.ticketChannelId,
        held: sql<boolean>`coalesce(${schema.orders.ticketClaimedUntil} > now(), false)`,
      })
      .from(schema.orders)
      .where(eq(schema.orders.reference, reference))
      .for("update");
    if (!order) return null;

    const open = order.status === "pending" || order.status === "awaiting_discord_join";
    const ticketless = allowTicketlessRetry && order.status === "confirmed" && !order.ticketChannelId;
    if (!open && !ticketless) return null;
    if (ticketless && order.held) return "busy";

    await tx
      .update(schema.orders)
      .set({
        status: "confirmed",
        handledBy,
        handledAt: new Date(),
        // Pressed on the staff message, so the staff message arrived.
        deliveryState: "delivered",
        ticketClaimToken: token,
        ticketClaimedUntil: sql`now() + ${TICKET_LEASE}`,
      })
      .where(eq(schema.orders.id, order.id));
    return { token, retry: ticketless };
  });
}

const RELEASED = { ticketClaimToken: null, ticketClaimedUntil: null };
const heldBy = (reference: string, token: string) =>
  and(
    eq(schema.orders.reference, reference),
    eq(schema.orders.ticketClaimToken, token),
    eq(schema.orders.status, "confirmed"),
  );

/**
 * Attach the ticket channel to the order. False when the claim is no longer
 * ours (the order was declined meanwhile, say), so the channel belongs to
 * nothing. Throws on a database error: then the channel may well be wanted.
 */
export async function recordOrderTicket(reference: string, token: string, ticketChannelId: string): Promise<boolean> {
  const db = getDb();
  if (!db) return false;
  const rows = await db
    .update(schema.orders)
    .set({ ticketChannelId, ...RELEASED })
    .where(heldBy(reference, token))
    .returning({ id: schema.orders.id });
  return rows.length === 1;
}

/** Let the next press try at once. With `awaitingJoin`, park the order for the buyer too. */
export async function releaseOrderClaim(reference: string, token: string, awaitingJoin = false): Promise<void> {
  const db = getDb();
  if (!db) return;
  try {
    await db
      .update(schema.orders)
      .set({ ...RELEASED, ...(awaitingJoin ? { status: "awaiting_discord_join" } : {}) })
      .where(heldBy(reference, token));
  } catch (error) {
    console.error("An order claim could not be released", error);
  }
}

/**
 * Records a staff decision made in Discord. Matched on the public reference,
 * which is the only identifier the Discord message carries.
 *
 * Pass `from` to make the transition conditional on the order's current status.
 * Discord buttons live on the message forever and carry no nonce, so the same
 * signed click can arrive twice — from a double-click, a retry, or a replay
 * inside the signature's five-minute freshness window. Matching on `reference`
 * alone let that re-run a terminal order: a second press of Confirm on a
 * `completed` order would drag it back to `confirmed`, overwrite who handled it,
 * and — because the caller never re-read the status — open a *second* ticket
 * channel and send the buyer a *second* DM.
 *
 * Returns whether a row actually changed, so the caller can stop before doing
 * anything with a side effect.
 */
export async function markOrderDecision(
  reference: string,
  status: OrderStatus,
  handledBy: string,
  ticketChannelId?: string | null,
  from?: OrderStatus[],
): Promise<boolean> {
  const db = getDb();
  if (!db || !reference) return false;
  try {
    return await writeOrderDecision(db, reference, status, handledBy, ticketChannelId, from);
  } catch (error) {
    console.error("Failed to record order decision:", error);
    return false;
  }
}

/**
 * What happened to a guarded decision:
 *  - "moved": the order was in one of the `from` statuses and now has the new one;
 *  - "already_final": the order exists but had left those statuses, so nothing changed;
 *  - "no_record": there is no row for that reference, or no database at all.
 */
export type OrderDecisionOutcome = "moved" | "already_final" | "no_record";

/**
 * markOrderDecision for a caller that has to tell its `false` cases apart.
 *
 * An order deleted from the admin, or one from before orders were saved ahead of
 * the staff message, can be in the staff channel with no row behind it. "Nothing changed" then means two
 * opposite things: a stale button on an order someone already closed, where the
 * buyer must not be messaged again, or an order that was never saved, where
 * there is no state to protect and the buyer still has to be told. A boolean
 * cannot say which, and reporting both as "already handled" left the second
 * kind of buyer with no answer.
 *
 * A database error is thrown rather than folded into either answer: the caller
 * cannot know whether the order was already closed, so it must not guess.
 */
export async function claimOrderDecision(
  reference: string,
  status: OrderStatus,
  handledBy: string,
  from: OrderStatus[],
): Promise<OrderDecisionOutcome> {
  const db = getDb();
  if (!db || !reference) return "no_record";
  if (await writeOrderDecision(db, reference, status, handledBy, null, from)) return "moved";
  const [existing] = await db
    .select({ id: schema.orders.id })
    .from(schema.orders)
    .where(eq(schema.orders.reference, reference))
    .limit(1);
  return existing ? "already_final" : "no_record";
}

/** The write behind both functions above. Throws on a database error; the callers decide what that means. */
async function writeOrderDecision(
  db: NonNullable<ReturnType<typeof getDb>>,
  reference: string,
  status: OrderStatus,
  handledBy: string,
  ticketChannelId?: string | null,
  from?: OrderStatus[],
): Promise<boolean> {
  const rows = await db
    .update(schema.orders)
    .set({
      status,
      handledBy,
      handledAt: new Date(),
      deliveryState: "delivered",
      ...(ticketChannelId ? { ticketChannelId } : {}),
    })
    .where(
      from && from.length > 0
        ? and(eq(schema.orders.reference, reference), inArray(schema.orders.status, from))
        : eq(schema.orders.reference, reference),
    )
    .returning({ id: schema.orders.id, reference: schema.orders.reference });

  /*
    A completed order gets its invoice automatically.

    Completion is the point the sale is real, and staff should not have to
    remember a second step to produce the document. Issued here rather than in
    the Discord route because this is the one place an order reaches
    `completed`, so a sale can never end up without an invoice depending on
    which path closed it.

    Best-effort on purpose: `onConflictDoNothing` leaves an invoice staff
    already issued by hand alone, and a failure here is logged without
    reversing the decision. Losing the auto-generated document is recoverable
    from the Orders admin; losing the completion is not.
  */
  if (status === "completed" && rows[0]) {
    const order = rows[0];
    try {
      await db
        .insert(schema.orderInvoices)
        .values({
          orderId: order.id,
          invoiceNo: order.reference ?? order.id,
          issuedBy: handledBy,
        })
        .onConflictDoNothing({ target: schema.orderInvoices.orderId });
    } catch (error) {
      console.error("Failed to auto-issue invoice for completed order:", error);
    }
  }

  return rows.length > 0;
}
