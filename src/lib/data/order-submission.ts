import "server-only";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { schema, type Database } from "@/lib/db/client";

/**
 * Placing an order, in the only order that cannot lose one: save it, tell
 * Discord, then record whether Discord got it.
 *
 * It used to be told to Discord first and saved afterwards "best effort", so a
 * failed save left staff acting on an order the site had never heard of, and a
 * timeout from Discord told the buyer to submit the same order again.
 */

/** Longer than a checkout can run, so an older 'pending' row has no worker left. */
const SENDING_STALE = sql`interval '2 minutes'`;
const REFERENCE_ATTEMPTS = 5;

export interface OrderToReserve {
  userId: string;
  /** One per checkout attempt, from the form. The same key is the same order. */
  submissionKey: string;
  /** What staff actually collect, after any creator-code discount. */
  total: number;
  /** Pre-discount total, kept so a past order stays auditable. */
  subtotal: number;
  discount: number;
  creatorCodeId: string | null;
  /** Text snapshot: survives the code being renamed or deleted later. */
  creatorCode: string | null;
  minecraftUsername: string;
  notes?: string;
  discordId: string;
  discordUsername: string;
  items: { productId?: string; name: string; quantity: number; price: number }[];
}

export type Reservation =
  | { kind: "reserved"; id: string; reference: string }
  /** This checkout was already submitted and its order stands. */
  | { kind: "existing"; reference: string }
  /** Another request is sending this same order right now. */
  | { kind: "in_progress" };

function newReference(): string {
  return `MZ-${new Date().toISOString().slice(0, 10).replaceAll("-", "")}-${randomUUID().slice(0, 6).toUpperCase()}`;
}

/** Save the order and its lines as 'pending' delivery. Throws when it could not be saved. */
export async function reserveOrder(
  db: Database,
  input: OrderToReserve,
  makeReference: () => string = newReference,
): Promise<Reservation> {
  for (let attempt = 0; attempt < REFERENCE_ATTEMPTS; attempt += 1) {
    const result = await db.transaction(async (tx): Promise<Reservation | null> => {
      const [existing] = await tx
        .select({
          id: schema.orders.id,
          reference: schema.orders.reference,
          state: schema.orders.deliveryState,
          stale: sql<boolean>`${schema.orders.createdAt} < now() - ${SENDING_STALE}`,
        })
        .from(schema.orders)
        .where(and(eq(schema.orders.userId, input.userId), eq(schema.orders.submissionKey, input.submissionKey)))
        .for("update");

      if (existing?.state === "failed") {
        // Discord definitely never had it, so this retry takes its place.
        await tx.delete(schema.orders).where(eq(schema.orders.id, existing.id));
      } else if (existing) {
        if (existing.state === "pending") {
          if (!existing.stale) return { kind: "in_progress" };
          // Whoever was sending it is gone, and may or may not have managed to.
          await tx.update(schema.orders).set({ deliveryState: "uncertain" }).where(eq(schema.orders.id, existing.id));
        }
        return { kind: "existing", reference: existing.reference ?? "" };
      }

      const reference = makeReference();
      const [order] = await tx
        .insert(schema.orders)
        .values({
          userId: input.userId,
          reference,
          submissionKey: input.submissionKey,
          deliveryState: "pending",
          totalAmount: input.total.toFixed(2),
          subtotalAmount: input.subtotal.toFixed(2),
          discountAmount: input.discount.toFixed(2),
          creatorCodeId: input.creatorCodeId,
          creatorCode: input.creatorCode,
          status: "pending",
          minecraftUsername: input.minecraftUsername,
          discordId: input.discordId,
          discordUsername: input.discordUsername,
          notes: input.notes || null,
        })
        // Either the reference is taken or the same checkout got here first.
        // Going round again tells which, and settles both.
        .onConflictDoNothing()
        .returning({ id: schema.orders.id });
      if (!order) return null;

      await tx.insert(schema.orderItems).values(
        input.items.map((item) => ({
          orderId: order.id,
          // A product deleted later nulls this column but keeps the line item,
          // so the name snapshot is what history actually renders.
          productId: item.productId ?? null,
          productName: item.name,
          quantity: item.quantity,
          price: item.price.toFixed(2),
        })),
      );
      return { kind: "reserved", id: order.id, reference };
    });
    if (result) return result;
  }
  throw new Error("No free order reference was found.");
}

/**
 *  - delivered: Discord has the message;
 *  - rejected: Discord refused it, so it is certainly not there;
 *  - uncertain: no usable answer (a timeout, a 5xx). It may be there.
 */
export type SendState = "delivered" | "rejected" | "uncertain";
export interface SendResult {
  state: SendState;
  messageId?: string | null;
}

/**
 * Send the staff message once. The bot's send carries a nonce, so repeating it
 * after a timeout gets the first message back instead of a second one. The
 * webhook has no such guard, so it is used only when the bot's message
 * certainly did not arrive.
 */
export async function deliverOrderMessage(senders: {
  bot?: () => Promise<SendResult>;
  webhook?: () => Promise<SendResult>;
}): Promise<SendResult> {
  const run = async (send: () => Promise<SendResult>): Promise<SendResult> => {
    try {
      return await send();
    } catch (error) {
      console.error("Discord did not answer an order request", error);
      return { state: "uncertain" };
    }
  };

  if (senders.bot) {
    let result = await run(senders.bot);
    if (result.state === "uncertain") {
      result = await run(senders.bot);
      // A refusal of the repeat says nothing about what the first one did.
      if (result.state === "rejected") result = { state: "uncertain" };
    }
    if (result.state !== "rejected") return result;
  }
  return senders.webhook ? run(senders.webhook) : { state: "rejected" };
}

/**
 * Record what became of the staff message. Best effort: when this write fails
 * the row stays 'pending', which the Orders page shows as not confirmed sent.
 */
export async function recordOrderDelivery(db: Database, orderId: string, result: SendResult): Promise<void> {
  try {
    await db
      .update(schema.orders)
      .set({
        deliveryState: result.state === "rejected" ? "failed" : result.state,
        discordMessageId: result.messageId ?? null,
      })
      .where(and(eq(schema.orders.id, orderId), eq(schema.orders.deliveryState, "pending")));
  } catch (error) {
    console.error("The delivery of an order could not be recorded", orderId, error);
  }
}
