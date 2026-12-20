/**
 * Pure store-order shapes and labels with no server-only dependencies (no
 * database client, no "server-only"). Safe to import from Client Components.
 * The repositories that actually read and write orders live in
 * "@/lib/data/orders", which must never be imported from client code.
 */

export type OrderStatus =
  | "pending"
  | "confirmed"
  | "rejected"
  | "awaiting_discord_join"
  /** Ticket closed by staff: the order was delivered, not merely accepted. */
  | "completed";

/**
 * Whether the staff message reached Discord. 'uncertain' is no clear answer;
 * 'pending' that stays so means the site could not record the answer.
 */
export type DeliveryState = "pending" | "delivered" | "failed" | "uncertain";

export function toDeliveryState(value: string): DeliveryState {
  return value === "pending" || value === "failed" || value === "uncertain" ? value : "delivered";
}

export interface OrderLine {
  name: string;
  quantity: number;
  price: number;
}

export interface StoreOrder {
  id: string;
  reference: string;
  status: OrderStatus;
  /** What staff collect, after any creator-code discount. */
  total: number;
  /** Pre-discount total. Equals `total` when no code was used. */
  subtotal: number;
  discount: number;
  /** Code snapshot; survives the code itself being deleted. */
  creatorCode: string | null;
  minecraftUsername: string | null;
  discordUsername: string | null;
  discordId: string | null;
  notes: string | null;
  handledBy: string | null;
  handledAt: string | null;
  ticketChannelId: string | null;
  deliveryState: DeliveryState;
  createdAt: string;
  items: OrderLine[];
}

/**
 * A member's own view of an order. Staff accountability (`handledBy`) and the
 * Discord resources behind the order (`ticketChannelId`, `discordId`) stay
 * server-side: the member has no use for them, and migration 076 already hides
 * the first two from owners at the REST layer.
 */
export type MemberOrder = Omit<StoreOrder, "handledBy" | "ticketChannelId" | "discordId" | "deliveryState"> & {
  handledBy?: null;
};

export const ORDER_STATUSES: OrderStatus[] = [
  "pending",
  "confirmed",
  "rejected",
  "awaiting_discord_join",
  "completed",
];

export function toOrderStatus(value: string | null): OrderStatus {
  return ORDER_STATUSES.includes(value as OrderStatus) ? (value as OrderStatus) : "pending";
}

/** Human label for a status, shared by the member and admin views. */
export function orderStatusLabel(status: OrderStatus): string {
  if (status === "completed") return "Completed";
  if (status === "confirmed") return "Confirmed";
  if (status === "rejected") return "Declined";
  if (status === "awaiting_discord_join") return "Awaiting Discord join";
  return "Awaiting staff review";
}
