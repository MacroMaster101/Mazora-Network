"use server";

import { randomUUID } from "node:crypto";
import { z } from "zod";
import { getDiscordIdentity, getSessionUserId } from "@/lib/auth";
import { resolveCreatorCode } from "@/lib/creator-code-resolve";
import { applyCreatorCode } from "@/lib/store-discount";
import { getGameModes, getProducts } from "@/lib/data/content";
import { getStoreCategoryConfigs } from "@/lib/data/store-categories";
import { deliverOrderMessage, recordOrderDelivery, reserveOrder } from "@/lib/data/order-submission";
import { getDb } from "@/lib/db/client";
import {
  getDiscordBotConfig,
  getDiscordBotToken,
  getDiscordGuildId,
  getDiscordInviteUrl,
  getStoreStaffRoleId,
  isGuildMember,
  sendBotChannelMessage,
} from "@/lib/discord";
import { hasOrderAwaitingStaff } from "@/lib/data/orders";
import { getSiteGeneralSettings } from "@/lib/data/site-settings";
import { throttleAuthAction } from "@/lib/rate-limit";
import {
  escapeDiscordMarkdown as escapeMarkdown,
  MAX_QUANTITY_PER_PRODUCT,
  mergeCartLines,
  STORE_PAUSED,
} from "@/lib/store-order-rules";
import { usd } from "@/lib/utils";

export interface StoreRequestResult {
  ok: boolean;
  message?: string;
  reference?: string;
  errors?: Record<string, string>;
}

const contactSchema = z.object({
  minecraftUsername: z
    .string()
    .trim()
    .min(3, "Enter your Minecraft username.")
    .max(16, "Minecraft usernames are at most 16 characters.")
    .regex(/^[A-Za-z0-9_]+$/, "Use only letters, numbers and underscores."),
  notes: z.string().trim().max(500, "Keep notes under 500 characters.").optional(),
  agreement: z.literal("yes", { error: "Confirm that this is a manual order request." }),
  website: z.string().max(0),
});

const itemsSchema = z
  .array(
    z.object({
      slug: z.string().min(1).max(100),
      qty: z.number().int().min(1).max(MAX_QUANTITY_PER_PRODUCT),
    }),
  )
  .min(1, "Your cart is empty.")
  .max(20, "Your cart contains too many different products.");

function fieldErrors(error: z.ZodError): Record<string, string> {
  const errors: Record<string, string> = {};
  for (const issue of error.issues) {
    const key = issue.path[0];
    if (typeof key === "string" && !errors[key]) errors[key] = issue.message;
  }
  return errors;
}

function getWebhookUrl(): string | null {
  const raw = process.env.DISCORD_STORE_WEBHOOK_URL?.trim();
  if (!raw) return null;
  try {
    const url = new URL(raw);
    const allowedHost = url.hostname === "discord.com" || url.hostname.endsWith(".discord.com");
    if (url.protocol !== "https:" || !allowedHost || !url.pathname.startsWith("/api/webhooks/")) return null;
    return url.toString();
  } catch {
    return null;
  }
}

const ORDER_RECEIVED =
  "Your request is with the Mazora team. A staff member will contact you using your preferred method.";
const ORDER_NOT_SAVED = "Your request could not be saved, so it was not sent. Nothing was charged; please try again shortly.";

export async function submitStoreRequest(
  _previous: StoreRequestResult,
  formData: FormData,
): Promise<StoreRequestResult> {
  // The Site Settings switch. The store page only shows a "paused" notice; the
  // action is a public endpoint, so the switch has to be re-read here or a
  // cart left open in another tab (or a crafted request) still places orders.
  if (!(await getSiteGeneralSettings()).storeEnabled) return { ok: false, message: STORE_PAUSED };

  const contact = contactSchema.safeParse({
    minecraftUsername: formData.get("minecraftUsername"),
    notes: formData.get("notes") || undefined,
    agreement: formData.get("agreement"),
    website: formData.get("website") || "",
  });

  if (!contact.success) return { ok: false, errors: fieldErrors(contact.error) };

  // The Discord identity is read from the signed-in session, never from the
  // submitted form: a crafted request must not be able to attach someone
  // else's Discord account (and therefore DM target) to an order.
  const discord = await getDiscordIdentity();
  if (!discord?.id) {
    return { ok: false, errors: { discordId: "Connect your Discord account to place the order." } };
  }

  // Throttle BEFORE the guild lookup below: that call goes out to Discord's API,
  // so checking quota afterwards would let a caller burn Discord rate limit
  // without ever touching ours. Bucketed on the Discord id as well as the
  // address, so players behind one shared connection do not consume each
  // other's checkout budget.
  const throttled = await throttleAuthAction("store-request", {
    limit: 5,
    windowMs: 10 * 60_000,
    identity: discord.id,
  });
  if (throttled) {
    return { ok: false, message: "Too many order requests were sent. Please wait a few minutes and try again." };
  }

  // Being signed in with Discord is not the same as being in the Mazora server.
  // Confirmed orders open a private ticket channel and send a DM, and neither
  // works for a non-member, so the join is required up front instead of the
  // order silently stalling after staff confirms it. A lookup failure (null)
  // is allowed through: a Discord outage must not close the store.
  const botToken = getDiscordBotToken();
  const guildId = getDiscordGuildId();
  if (botToken && guildId && (await isGuildMember(botToken, guildId, discord.id)) === false) {
    return {
      ok: false,
      errors: {
        discordId: `Join the Mazora Discord server first — staff deliver this order in a private ticket there. ${getDiscordInviteUrl()}`,
      },
    };
  }

  let rawItems: unknown;
  try {
    rawItems = JSON.parse(String(formData.get("items") ?? "[]"));
  } catch {
    return { ok: false, message: "Your cart could not be read. Refresh the page and try again." };
  }

  const submittedItems = itemsSchema.safeParse(rawItems);
  if (!submittedItems.success) {
    return { ok: false, message: submittedItems.error.issues[0]?.message ?? "Your cart is invalid." };
  }
  // One line per product from here on. The schema caps each entry, not each
  // product, so the same slug repeated would otherwise stack past the ceiling.
  const cartLines = mergeCartLines(submittedItems.data);
  if (!cartLines) {
    return {
      ok: false,
      message: `You can order at most ${MAX_QUANTITY_PER_PRODUCT} of one product. Lower the quantity and try again.`,
    };
  }

  const botConfig = getDiscordBotConfig();
  const webhookUrl = getWebhookUrl();
  if (!botConfig && !webhookUrl) {
    return { ok: false, message: "Discord order requests are not configured yet. Please contact Mazora staff." };
  }

  const db = getDb();
  const userId = await getSessionUserId();
  if (!db || !userId) return { ok: false, message: ORDER_NOT_SAVED };

  const [products, modes] = await Promise.all([getProducts(), getGameModes()]);
  const categoryConfigs = await getStoreCategoryConfigs(modes);
  const productBySlug = new Map(products.map((product) => [product.slug, product]));
  const orderItems = [];

  for (const submitted of cartLines) {
    const product = productBySlug.get(submitted.slug);
    if (!product) return { ok: false, message: "One of the products in your cart is no longer available." };
    const modeSlug = product.gameModeSlug ?? "survival-smp";
    const mode = modes.find((item) => item.slug === modeSlug);
    const category = categoryConfigs.find(
      (item) => item.gameModeSlug === modeSlug && item.key === product.category && item.enabled,
    );
    const subcategoryKey = product.subcategory ?? product.billing;
    const subcategoryAvailable = !category?.useSubcategories
      || Boolean(subcategoryKey && category.subcategories.some((item) => item.key === subcategoryKey && item.enabled));
    if (!mode || mode.storeStatus !== "live" || !category || !subcategoryAvailable) {
      return { ok: false, message: "One of the products in your cart is not currently available." };
    }
    const price = product.salePrice ?? product.price;
    orderItems.push({
      productId: product.id,
      name: product.name,
      quantity: submitted.qty,
      price,
      lineTotal: price * submitted.qty,
    });
  }

  /*
    Every money figure below comes from ONE arithmetic.

    This used to compute `subtotal` here by summing floats (`price * qty`), take
    `discount` from store-discount.ts's exact integer-cent path, and then do
    `subtotal - discount` across the two. store-discount.ts exists precisely so
    money is never computed in floating point, and its result already carries an
    exact `subtotal` and `total` — they were simply discarded. The persisted
    totals could therefore disagree by a cent with what the buyer was quoted at
    checkout, which is the one place a rounding difference is not cosmetic.

    Running the no-code case through applyCreatorCode with 0% keeps a plain
    order on the same path as a discounted one, rather than having two ways to
    add up a cart.
  */
  const discountLines = orderItems.map((item) => ({
    productId: item.productId ?? "",
    name: item.name,
    quantity: item.quantity,
    unitPrice: item.price,
  }));
  let priced = applyCreatorCode(
    discountLines.map((line) => ({ ...line, eligible: false })),
    0,
  );

  // The creator code is re-resolved from scratch against the products just
  // loaded above. Only the code STRING comes from the browser — the percentage,
  // the eligibility list and the arithmetic are all read from the database, so a
  // crafted form cannot invent a discount.
  const submittedCode = String(formData.get("creatorCode") ?? "").trim();
  let creatorCodeId: string | null = null;
  let creatorCodeLabel: string | null = null;
  let creatorPercentOff = 0;
  let discount = 0;

  if (submittedCode) {
    const outcome = await resolveCreatorCode(submittedCode, discountLines);
    if (!outcome.ok) {
      // The buyer was quoted a discounted total at checkout. Silently charging
      // the full price instead is a worse failure than refusing the submission,
      // so the order stops here and says which of the two happened.
      return {
        ok: false,
        message:
          outcome.reason === "not_applicable"
            ? "That discount code no longer applies to your cart. Remove it and try again."
            : "That discount code expired while you were checking out. Remove it and try again.",
      };
    }
    creatorCodeId = outcome.resolved.code.id;
    creatorCodeLabel = outcome.resolved.code.code;
    creatorPercentOff = outcome.resolved.code.percentOff;
    priced = outcome.resolved.result;
    discount = priced.discount;
  }

  // Exact, and guaranteed to satisfy subtotal - discount === total.
  const subtotal = priced.subtotal;
  const total = priced.total;

  // Line figures come from the same result, so the per-line amounts shown in
  // Discord always sum to the order subtotal.
  for (const [index, item] of orderItems.entries()) {
    const line = priced.lines[index];
    if (line) item.lineTotal = line.lineSubtotal;
  }
  // Only the primary role is pinged. The variable may list several roles that
  // are allowed to action orders; @mentioning all of them on every request
  // would turn a permission grant into a notification storm.
  const staffRoleId = getStoreStaffRoleId();
  // And only for a member's first order still waiting on staff. Later requests
  // while that one is pending are posted the same way, buttons included, just
  // without the ping, so a member cannot turn the five-per-ten-minutes limit
  // into five pings of the staff role. Asked only when there is a role to ping.
  const alreadyWaiting = staffRoleId
    ? await hasOrderAwaitingStaff({ userId, discordId: discord.id })
    : false;

  // Saved BEFORE Discord hears about it: staff can only be told about an order
  // the site can find again, and a repeated submit finds the first one.
  const submittedKey = z.uuid().safeParse(formData.get("submissionKey"));
  let reservation;
  try {
    reservation = await reserveOrder(db, {
      userId,
      submissionKey: submittedKey.success ? submittedKey.data : randomUUID(),
      total,
      subtotal,
      discount,
      creatorCodeId,
      creatorCode: creatorCodeLabel,
      minecraftUsername: contact.data.minecraftUsername,
      notes: contact.data.notes,
      discordId: discord.id,
      discordUsername: discord.username,
      items: orderItems,
    });
  } catch (error) {
    console.error("A store order could not be saved", error);
    return { ok: false, message: ORDER_NOT_SAVED };
  }
  if (reservation.kind === "in_progress") {
    return { ok: false, message: "This request is already being sent. Give it a minute, then check your orders." };
  }
  if (reservation.kind === "existing") {
    return { ok: true, reference: reservation.reference, message: ORDER_RECEIVED };
  }
  const { id: orderId, reference } = reservation;
  const pingRoleId = staffRoleId && !alreadyWaiting ? staffRoleId : null;
  const mention = pingRoleId ? `<@&${pingRoleId}>` : undefined;
  const itemLines = orderItems
    .map((item) => `**${item.quantity}× ${item.name}** — ${usd(item.lineTotal)} (${usd(item.price)} each)`)
    .join("\n")
    .slice(0, 1024);
  // The ID comes from the session's Discord OAuth identity, so the mention is
  // always verified. It renders as a clickable mention without pinging anyone.
  const discordValue = `@${escapeMarkdown(discord.username)} · <@${discord.id}> ✓ verified`;

  const embed = {
    title: `New manual order · ${reference}`,
    description: "No payment has been collected. Contact the player on Discord, arrange payment manually, then fulfil the items in-game.",
    color: 0x9b5cff,
    fields: [
      { name: "Minecraft username", value: escapeMarkdown(contact.data.minecraftUsername), inline: true },
      // "Order total" MUST keep this exact field name and stay a single clean
      // money string: src/app/api/discord/interactions/route.ts reads it back by
      // name to build the ticket embed, the buyer DM and the purchase
      // announcement. Renaming it blanks the total on all three, silently.
      { name: "Order total", value: usd(total), inline: true },
      ...(creatorCodeLabel
        ? [{
            name: "Discount code",
            value: `**${escapeMarkdown(creatorCodeLabel)}** · −${usd(discount)} (${creatorPercentOff}%) · was ${usd(subtotal)}`,
          }]
        : []),
      { name: "Discord", value: discordValue },
      { name: "Items", value: itemLines },
      { name: "Player notes", value: escapeMarkdown(contact.data.notes || "None") },
    ],
    footer: { text: "Manual store request · Payment pending" },
    timestamp: new Date().toISOString(),
  };

  const basePayload = {
    content: mention,
    allowed_mentions: pingRoleId ? { roles: [pingRoleId] } : { parse: [] },
    embeds: [embed],
  };

  // Orders get Confirm/Reject buttons when the bot is configured: staff
  // decisions are DM'd to the player automatically by the interactions
  // endpoint. Every order carries a verified Discord ID.
  const components =
    botConfig
      ? [
          {
            type: 1,
            components: [
              {
                type: 2,
                style: 3,
                label: "Confirm order",
                // The DM target is the verified session Discord ID, never a
                // client-supplied value, so staff decisions reach the real buyer.
                custom_id: `mzo:confirm:${discord.id}:${reference}`,
              },
              {
                type: 2,
                style: 4,
                label: "Reject",
                custom_id: `mzo:reject:${discord.id}:${reference}`,
              },
            ],
          },
        ]
      : undefined;

  const delivery = await deliverOrderMessage({
    bot: botConfig ? () => sendBotChannelMessage(botConfig, { ...basePayload, components }, reference) : undefined,
    webhook: webhookUrl
      ? async () => {
          const response = await fetch(webhookUrl, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ ...basePayload, username: "Mazora Store" }),
            cache: "no-store",
            signal: AbortSignal.timeout(10_000),
          });
          if (response.ok) return { state: "delivered" };
          console.error("Failed to send store request to Discord", response.status);
          return { state: response.status >= 500 ? "uncertain" : "rejected" };
        }
      : undefined,
  });
  await recordOrderDelivery(db, orderId, delivery);

  if (delivery.state === "rejected") {
    return { ok: false, message: "Discord could not receive your request. Nothing was charged; please try again shortly." };
  }

  // "uncertain" is a success for the buyer: the order is saved and staff see it
  // on the Orders page, marked as maybe missing from Discord. Asking for a
  // second submit is what used to produce duplicates.
  return { ok: true, reference, message: ORDER_RECEIVED };
}
