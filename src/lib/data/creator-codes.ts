import "server-only";
import { cache } from "react";
import { unstable_cache } from "next/cache";
import { and, desc, eq, getTableColumns, gt, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import { getDb, schema } from "@/lib/db/client";
import { SOCIAL_PLATFORM_KEYS, type CreatorSocial } from "@/lib/creator-socials";
import { getProducts } from "@/lib/data/content";

/**
 * Creator code repositories. Reads only — writes go through the validated
 * server actions in "@/lib/actions/creator-codes".
 *
 * Every read degrades to an empty result without DATABASE_URL, matching the
 * rest of src/lib/data: a missing database shows an empty state, never an error
 * page and never invented content.
 */

export interface CreatorCode {
  id: string;
  code: string;
  codeType: "creator" | "event";
  /** Creator name for creator codes; event/campaign name for event codes. */
  creatorName: string;
  discordUsername: string | null;
  socials: CreatorSocial[];
  percentOff: number;
  enabled: boolean;
  expiresAt: string | null;
  internalNote: string | null;
  showPublicAlert: boolean;
  alertHeadline: string | null;
  alertBadge: string | null;
  alertPosition: "bottom-right" | "bottom-left";
  /** Sitewide eligibility, set deliberately. Overrides `productIds`. */
  appliesToAllProducts: boolean;
  /**
   * Hand-picked eligibility. Empty means the code discounts nothing unless
   * `appliesToAllProducts` is set — "everything" is never inferred from an
   * empty list, because a list can also empty itself when a picked product is
   * deleted.
   */
  productIds: string[];
  createdAt: string;
}

import type {
  PublicDiscountAlertProduct,
  PublicDiscountAlert,
} from "@/lib/store-discount";
export type {
  PublicDiscountAlertProduct,
  PublicDiscountAlert,
} from "@/lib/store-discount";
export { getBestDiscountAlert } from "@/lib/store-discount";

export interface CreatorCodeStats {
  codeId: string;
  /** Orders carrying the code, excluding rejected ones. */
  placed: number;
  /** Orders staff actually confirmed. */
  confirmed: number;
  /** Subtotal driven, summed over confirmed orders only. */
  revenue: number;
  /** Discount given, summed over confirmed orders only. */
  discountGiven: number;
}

/**
 * Narrows the stored jsonb back to the typed shape.
 *
 * The column is jsonb, so Drizzle hands it back as `unknown` — anything written
 * before a validation rule existed, or by hand in SQL, has to be filtered out
 * here rather than trusted into the UI.
 */
function toSocials(value: unknown): CreatorSocial[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const entry = item as { platform?: unknown; url?: unknown };
    if (typeof entry.platform !== "string" || typeof entry.url !== "string") return [];
    if (!SOCIAL_PLATFORM_KEYS.includes(entry.platform as never)) return [];
    return [{ platform: entry.platform as CreatorSocial["platform"], url: entry.url }];
  });
}

/** Uppercase + trim. Applied to every write and every lookup, without exception. */
export function normaliseCode(value: string): string {
  return value.trim().toUpperCase();
}

/**
 * Postgres can contain special timestamp values (for example `infinity`) that
 * the driver represents as an Invalid Date. Calling `toISOString()` on one
 * throws a RangeError and used to take down the entire Store admin page.
 * Invalid optional expiries are omitted from admin output and are rejected by
 * the redemption path below instead of behaving like a permanent code.
 */
function optionalDateIso(value: Date | null): string | null {
  if (!value || !Number.isFinite(value.getTime())) return null;
  return value.toISOString();
}

function toCreatorCode(
  row: typeof schema.creatorCodes.$inferSelect,
  productIds: string[],
): CreatorCode {
  return {
    id: row.id,
    code: row.code,
    codeType: row.codeType === "event" ? "event" : "creator",
    creatorName: row.creatorName,
    discordUsername: row.discordUsername,
    socials: toSocials(row.socials),
    percentOff: row.percentOff,
    enabled: row.enabled,
    expiresAt: optionalDateIso(row.expiresAt),
    internalNote: row.internalNote,
    appliesToAllProducts: Boolean(row.appliesToAllProducts),
    showPublicAlert: Boolean(row.showPublicAlert),
    alertHeadline: row.alertHeadline,
    alertBadge: row.alertBadge,
    alertPosition: row.alertPosition === "bottom-left" ? "bottom-left" : "bottom-right",
    productIds,
    createdAt: row.createdAt.toISOString(),
  };
}

/** Every code, newest first. Admin only — callers must authorize first. */
export async function getCreatorCodes(): Promise<CreatorCode[]> {
  const db = getDb();
  if (!db) return [];
  try {
    /*
      Fetch codes and their eligibility in one statement. The previous two-step
      read left the Store hub suspended if the second `IN ($1)` query lost its
      client while a navigation was cancelled; the pooler then showed that read
      waiting on ClientRead indefinitely. A join has one lifecycle and cannot
      strand the page between "codes loaded" and "products loaded".
    */
    const rows = await db
      .select({
        ...getTableColumns(schema.creatorCodes),
        eligibleProductId: schema.creatorCodeProducts.productId,
      })
      .from(schema.creatorCodes)
      .leftJoin(
        schema.creatorCodeProducts,
        eq(schema.creatorCodeProducts.codeId, schema.creatorCodes.id),
      )
      .orderBy(desc(schema.creatorCodes.createdAt));

    const grouped = new Map<
      string,
      { row: typeof schema.creatorCodes.$inferSelect; productIds: string[] }
    >();
    for (const { eligibleProductId, ...row } of rows) {
      const entry = grouped.get(row.id) ?? { row, productIds: [] };
      if (eligibleProductId) entry.productIds.push(eligibleProductId);
      grouped.set(row.id, entry);
    }
    return [...grouped.values()].map(({ row, productIds }) => toCreatorCode(row, productIds));
  } catch (error) {
    console.error("Failed to load creator codes:", error);
    return [];
  }
}

/**
 * A code a buyer may actually redeem right now: it exists, is enabled, and has
 * not expired. Returns null for all three failure modes so the checkout can
 * give one generic answer rather than confirming which codes exist.
 */
export async function getRedeemableCreatorCode(code: string): Promise<CreatorCode | null> {
  const db = getDb();
  const normalised = normaliseCode(code);
  if (!db || !normalised) return null;
  try {
    const rows = await db
      .select({
        ...getTableColumns(schema.creatorCodes),
        eligibleProductId: schema.creatorCodeProducts.productId,
      })
      .from(schema.creatorCodes)
      .leftJoin(
        schema.creatorCodeProducts,
        eq(schema.creatorCodeProducts.codeId, schema.creatorCodes.id),
      )
      .where(eq(schema.creatorCodes.code, normalised))
      .orderBy(schema.creatorCodeProducts.productId);
    if (rows.length === 0) return null;
    const { eligibleProductId: _firstProductId, ...row } = rows[0];
    if (!row || !row.enabled) return null;
    if (row.expiresAt) {
      const expiryTime = row.expiresAt.getTime();
      if (!Number.isFinite(expiryTime) || expiryTime <= Date.now()) return null;
    }

    const productIds = rows.flatMap(({ eligibleProductId }) =>
      eligibleProductId ? [eligibleProductId] : [],
    );
    return toCreatorCode(row, productIds);
  } catch (error) {
    console.error("Failed to load creator code:", error);
    return null;
  }
}

/**
 * Attribution per code.
 *
 * Placed and confirmed are counted separately because a pending order is not
 * revenue, and the money figures sum over confirmed orders alone so a rejected
 * or abandoned request never inflates a creator's numbers.
 */
export async function getCreatorCodeStats(): Promise<Map<string, CreatorCodeStats>> {
  const stats = new Map<string, CreatorCodeStats>();
  const db = getDb();
  if (!db) return stats;

  try {
    /*
      Aggregated in SQL rather than by reading the table.

      This used to be `db.select().from(schema.orders)` with the filtering and
      summing done in JavaScript — every column of every order ever placed,
      pulled into the lambda on each render of the admin Store hub, growing
      without bound. It also defeated `orders_creator_code_idx`, the partial
      index migration 023 adds for exactly this query.

      "completed" is a confirmed order whose ticket was closed, so it counts as
      confirmed business. "rejected" is excluded from every figure, including
      `placed`, so an abandoned request never inflates a creator's numbers. So is
      one that never reached staff: the buyer was told to send it again.
    */
    const rows = await db
      .select({
        codeId: schema.orders.creatorCodeId,
        placed: sql<number>`count(*)`,
        confirmed: sql<number>`count(*) filter (where ${schema.orders.status} in ('confirmed', 'completed'))`,
        revenue: sql<number>`coalesce(sum(coalesce(${schema.orders.subtotalAmount}, ${schema.orders.totalAmount}, 0)) filter (where ${schema.orders.status} in ('confirmed', 'completed')), 0)`,
        discountGiven: sql<number>`coalesce(sum(coalesce(${schema.orders.discountAmount}, 0)) filter (where ${schema.orders.status} in ('confirmed', 'completed')), 0)`,
      })
      .from(schema.orders)
      .where(and(isNotNull(schema.orders.creatorCodeId), ne(schema.orders.status, "rejected"), ne(schema.orders.deliveryState, "failed")))
      .groupBy(schema.orders.creatorCodeId);

    for (const row of rows) {
      if (!row.codeId) continue;
      stats.set(row.codeId, {
        codeId: row.codeId,
        // Postgres returns bigint/numeric aggregates as strings over the wire.
        placed: Number(row.placed ?? 0),
        confirmed: Number(row.confirmed ?? 0),
        revenue: Number(row.revenue ?? 0),
        discountGiven: Number(row.discountGiven ?? 0),
      });
    }
  } catch (error) {
    console.error("Failed to load creator code stats:", error);
  }
  return stats;
}

/** Data-cache tag of the public discount alerts: code and product saves purge it. */
export const DISCOUNT_ALERTS_TAG = "public-discount-alerts";
const DISCOUNT_ALERTS_TTL_SECONDS = 60;

/*
  Shared by every request and instance. The alerts ride in the root layout, so
  they were one to three queries (the codes, their products and the whole
  catalogue) on every page view. Saving a code or a product purges the tag; the
  TTL bounds how long a code that reaches its expiry is still listed, and an
  expired one is dropped on the way out regardless. A failed read throws inside
  the cached function, so unstable_cache never stores it.
*/
const readCachedDiscountAlerts = unstable_cache(loadActivePublicDiscountAlerts, [DISCOUNT_ALERTS_TAG], {
  tags: [DISCOUNT_ALERTS_TAG],
  revalidate: DISCOUNT_ALERTS_TTL_SECONDS,
});

/**
 * Returns all currently active public discount promotions to display across
 * website pages as an interactive floating carousel. From the shared cache,
 * once per request.
 */
export const getActivePublicDiscountAlerts = cache(async (): Promise<PublicDiscountAlert[]> => {
  if (!getDb()) return [];
  try {
    const now = Date.now();
    return (await readCachedDiscountAlerts()).filter(
      (alert) => !alert.expiresAt || new Date(alert.expiresAt).getTime() > now,
    );
  } catch (err) {
    console.error("Failed to load active public discount alerts:", err);
    return [];
  }
});


/*
  The alerts ride in the root layout, so their product lists are serialised
  into every page while a promotion runs — once per alert. A sitewide code used
  to carry the whole catalogue. Each alert now carries at most this many
  previews, with only the fields the floating alert and its eligible-items
  dialog render or hand to the cart. Eligibility itself is decided by
  `productIds` / `isAllProducts`, never by this list.
*/
export const ALERT_PRODUCT_PREVIEW_LIMIT = 48;

async function loadActivePublicDiscountAlerts(): Promise<PublicDiscountAlert[]> {
  const db = getDb();
  if (!db) return [];
  // Errors propagate: getActivePublicDiscountAlerts logs them, and the cache
  // never stores a failure as "no alerts".
  const now = new Date();
  const rows = await db
    .select()
    .from(schema.creatorCodes)
    .where(
      and(
        eq(schema.creatorCodes.showPublicAlert, true),
        eq(schema.creatorCodes.enabled, true),
        or(
          isNull(schema.creatorCodes.expiresAt),
          gt(schema.creatorCodes.expiresAt, now),
        ),
      ),
    )
    .orderBy(desc(schema.creatorCodes.createdAt))
    .limit(8);

  if (rows.length === 0) return [];

  const rowIds = rows.map((r) => r.id);

  // Fetch hand-picked product associations in a single query
  const codeProducts = await db
    .select({ codeId: schema.creatorCodeProducts.codeId, productId: schema.creatorCodeProducts.productId })
    .from(schema.creatorCodeProducts)
    .where(inArray(schema.creatorCodeProducts.codeId, rowIds));

  const productIdsByCode = new Map<string, string[]>();
  for (const item of codeProducts) {
    const list = productIdsByCode.get(item.codeId) ?? [];
    list.push(item.productId);
    productIdsByCode.set(item.codeId, list);
  }

  // Load active products once to map previews
  const allProducts = await getProducts();
  const toPreview = (p: (typeof allProducts)[number]): PublicDiscountAlertProduct => ({
    id: p.id,
    name: p.name,
    slug: p.slug,
    price: p.price,
    salePrice: p.salePrice ?? null,
    category: p.category,
    subcategory: p.subcategory ?? null,
    accent: p.accent,
    image: p.imageUrl ?? null,
  });

  return rows.flatMap((row) => {
    const productIds = productIdsByCode.get(row.id) ?? [];
    const isAllProducts = Boolean(row.appliesToAllProducts);

    /*
      Advertise only what checkout will actually honour. Sitewide is the
      stored flag, matching resolveCreatorCode — a code with neither the flag
      nor any picks discounts nothing, so promoting it across every page
      would send buyers to a checkout that refuses the code.
    */
    if (!isAllProducts && productIds.length === 0) return [];

    const picked = new Set(productIds);
    const eligible = isAllProducts ? allProducts : allProducts.filter((p) => Boolean(p.id && picked.has(p.id)));
    const eligibleProducts = eligible.slice(0, ALERT_PRODUCT_PREVIEW_LIMIT).map(toPreview);

    const defaultBadge = row.codeType === "event" ? "SPECIAL EVENT" : "CREATOR CODE";
    const defaultHeadline = `${row.percentOff}% off eligible items with code ${row.code}`;

    return [{
      code: row.code,
      codeType: row.codeType === "event" ? "event" : "creator",
      creatorName: row.creatorName,
      percentOff: row.percentOff,
      badge: row.alertBadge?.trim() || defaultBadge,
      headline: row.alertHeadline?.trim() || defaultHeadline,
      position: "bottom-right",
      expiresAt: optionalDateIso(row.expiresAt),
      productIds,
      eligibleProducts,
      eligibleCount: eligible.length,
      isAllProducts,
    }];
  });
}

