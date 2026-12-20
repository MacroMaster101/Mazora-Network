/**
 * Content repositories. Pages import ONLY from here (and players/status), never
 * the database driver directly, so the data source stays a single swappable seam.
 *
 * The demo fixtures are gone. Anything not yet backed by real rows returns an
 * empty list and the page says so plainly — a page must never invent content it
 * does not have. Today the store and vote sites read from the database; the
 * remaining sections fill in as their tables are populated.
 */
import { cache } from "react";
import { and, asc, desc, eq, getTableColumns, inArray, isNull, lte, ne, or, sql } from "drizzle-orm";
import type {
  Accent,
  EventItem,
  GalleryImage,
  GameMode,
  NewsArticle,
  Product,
  RuleCategory,
  VoteSite,
  TopVoter,
} from "@/lib/types";
import { INTERNAL_ROLE, normalizeRoleKey, publicRole, roleLabel } from "@/lib/auth/roles";
import { getDb, schema } from "@/lib/db/client";
import { publicVoterName } from "@/lib/data/directory-merge";
import { hiddenStaffIds } from "@/lib/data/staff-visibility";
import { getRegistrationCounts } from "@/lib/data/event-registrations";
import { effectiveEventStatus, isKnownEventStatus } from "@/lib/events/status";
import { getSupabaseAdmin } from "@/lib/supabase/admin";

/* ------------------------------------------------------------------ *
 * Store — backed by the products table (see scripts/seed-store.ts).
 * ------------------------------------------------------------------ */

type ProductRow = typeof schema.products.$inferSelect;

function toProduct(row: ProductRow): Product {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    imageUrl: row.imageUrl ?? undefined,
    category: row.category as Product["category"],
    description: row.description ?? "",
    price: Number(row.price),
    salePrice: row.salePrice != null ? Number(row.salePrice) : undefined,
    features: Array.isArray(row.features) ? (row.features as string[]) : [],
    accent: (row.accent ?? "violet") as Product["accent"],
    badge: row.badge ?? undefined,
    family: row.family ?? undefined,
    billing: (row.billing ?? undefined) as Product["billing"],
    subcategory: (row.subcategory ?? undefined) as Product["subcategory"],
    gameModeSlug: row.gameModeSlug,
    sortOrder: row.sortOrder,
    enabled: row.enabled,
  };
}

/*
  The public readers below are wrapped in React cache() so that
  generateMetadata and the page body share one query per request instead of
  each running their own — the same pattern already used in
  src/lib/data/players.ts. Function declarations hoist, so the cached export
  can precede its implementation.
*/
export const getProducts = cache(loadProducts);
async function loadProducts(): Promise<Product[]> {
  const admin = getSupabaseAdmin();
  if (admin) {
    try {
      const { data, error } = await admin
        .from("products")
        .select("*")
        .eq("enabled", true)
        .order("sort_order", { ascending: true });

      if (!error && data) {
        return data.map((row) => ({
          id: String(row.id),
          slug: String(row.slug),
          name: String(row.name),
          imageUrl: row.image_url ?? undefined,
          category: row.category as Product["category"],
          description: row.description ?? "",
          price: Number(row.price),
          salePrice: row.sale_price != null ? Number(row.sale_price) : undefined,
          features: Array.isArray(row.features) ? row.features : [],
          accent: (row.accent ?? "violet") as Product["accent"],
          badge: row.badge ?? undefined,
          family: row.family ?? undefined,
          billing: row.billing ?? undefined,
          subcategory: row.subcategory ?? undefined,
          gameModeSlug: row.game_mode_slug ?? "survival-smp",
          sortOrder: Number(row.sort_order ?? 0),
          enabled: Boolean(row.enabled),
        }));
      }
    } catch {
      // Fallthrough to Drizzle driver below
    }
  }

  const db = getDb();
  if (!db) return [];
  try {
    const rows = await db
      .select()
      .from(schema.products)
      .where(eq(schema.products.enabled, true))
      .orderBy(asc(schema.products.sortOrder));
    return rows.map(toProduct);
  } catch {
    return [];
  }
}

export const getProduct = cache(loadProduct);
async function loadProduct(slug: string): Promise<Product | null> {
  const products = await getProducts();
  return products.find((p) => p.slug === slug) ?? null;
}

export async function getAdminProducts(): Promise<Product[]> {
  /*
    Admin Store pages already require DATABASE_URL for their other reads. Use
    that same bounded Postgres pool first instead of waiting on service-role
    PostgREST before falling back to it. The Store hub starts five reads in
    parallel; a stalled REST request left the whole server component suspended
    behind loading.tsx even while the direct products query completed in under
    a second.

    Supabase remains the fallback for environments that intentionally provide
    only the service-role client, or if the direct query fails.
  */
  const db = getDb();
  if (db) {
    try {
      const rows = await db.select().from(schema.products).orderBy(asc(schema.products.sortOrder));
      return rows.map(toProduct);
    } catch {
      // Fall through to the service-role API.
    }
  }

  const admin = getSupabaseAdmin();
  if (admin) {
    try {
      const { data, error } = await admin
        .from("products")
        .select("*")
        .order("sort_order", { ascending: true });

      if (!error && data) {
        return data.map((row) => ({
          id: String(row.id),
          slug: String(row.slug),
          name: String(row.name),
          imageUrl: row.image_url ?? undefined,
          category: row.category as Product["category"],
          description: row.description ?? "",
          price: Number(row.price),
          salePrice: row.sale_price != null ? Number(row.sale_price) : undefined,
          features: Array.isArray(row.features) ? row.features : [],
          accent: (row.accent ?? "violet") as Product["accent"],
          badge: row.badge ?? undefined,
          family: row.family ?? undefined,
          billing: row.billing ?? undefined,
          subcategory: row.subcategory ?? undefined,
          gameModeSlug: row.game_mode_slug ?? "survival-smp",
          sortOrder: Number(row.sort_order ?? 0),
          enabled: Boolean(row.enabled),
        }));
      }
    } catch {
      // Fallthrough to Drizzle
    }
  }
  return [];
}

/* ------------------------------------------------------------------ *
 * Voting — vote sites live in the database; standings come from votes.
 * ------------------------------------------------------------------ */

export async function getVoteSites(): Promise<VoteSite[]> {
  const { getAdminVoteSites, publicVoteSites } = await import("@/lib/data/voting");
  return publicVoteSites(await getAdminVoteSites());
}

export async function getTopVoters(): Promise<TopVoter[]> {
  const db = getDb();
  if (!db) return [];

  try {
    /*
      Only active accounts stand on the public board, as on the player list: a
      suspended or deleted member's votes stay counted in vote_history but their
      name is not shown. A site username is passed through publicUsername like
      the roster's, so an email-handle name never reaches the page; the email is
      read for that check alone and dropped below.
    */
    const rows = await db
      .select({
        userId: schema.voteHistory.userId,
        minecraftUsername: schema.minecraftAccounts.minecraftUsername,
        profileUsername: schema.profiles.username,
        email: sql<string | null>`(select u.email from auth.users u where u.id = ${schema.voteHistory.userId})`,
        dailyVotes: sql<number>`cast(count(case when ${schema.voteHistory.votedAt} >= now() - interval '24 hours' then 1 end) as integer)`,
        weeklyVotes: sql<number>`cast(count(case when ${schema.voteHistory.votedAt} >= now() - interval '7 days' then 1 end) as integer)`,
        monthlyVotes: sql<number>`cast(count(case when ${schema.voteHistory.votedAt} >= date_trunc('month', now()) then 1 end) as integer)`,
        lastMonthVotes: sql<number>`cast(count(case when ${schema.voteHistory.votedAt} >= date_trunc('month', now() - interval '1 month') and ${schema.voteHistory.votedAt} < date_trunc('month', now()) then 1 end) as integer)`,
        /*
          The one window with no time bound, and the reason vote_history cannot
          simply be aged out: this is a lifetime total counted from the rows
          themselves. Every other column above only reads recent rows, so a
          retention job would pass review and still zero these months later.
          See the note on `voteHistory` in lib/db/schema.ts.
        */
        allTimeVotes: sql<number>`cast(count(*) as integer)`,
      })
      .from(schema.voteHistory)
      .innerJoin(schema.profiles, and(
        eq(schema.voteHistory.userId, schema.profiles.userId),
        eq(schema.profiles.accountStatus, "active"),
      ))
      .leftJoin(schema.minecraftAccounts, eq(schema.voteHistory.userId, schema.minecraftAccounts.userId))
      .groupBy(schema.voteHistory.userId, schema.profiles.username, schema.minecraftAccounts.minecraftUsername)
      /*
        Ordered and capped in SQL. This feeds the public /vote page, which is
        force-dynamic, so without a bound every visitor downloaded one row per
        account that has ever voted — in arbitrary order — to display a top ten.
        buildLeaderboard in players.ts already caps at 100; this matches it.
      */
      .orderBy(sql`count(*) desc`)
      .limit(100);

    return rows.map(({ userId, minecraftUsername, profileUsername, email, ...votes }) => ({
      username: publicVoterName({ userId, minecraftUsername, profileUsername, email }),
      ...votes,
    }));
  } catch (error) {
    console.error("Failed to query top voters from database:", error);
    return [];
  }
}

/* ------------------------------------------------------------------ *
 * Not yet backed by real content. These return nothing on purpose: the
 * pages render an explicit empty state rather than placeholder copy.
 * ------------------------------------------------------------------ */

type GameModeRow = typeof schema.gameModes.$inferSelect;

function toGameMode(row: GameModeRow): GameMode {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    icon: row.icon,
    accent: row.accent as Accent,
    tagline: row.tagline ?? "",
    description: row.description ?? "",
    players: row.playerCount,
    version: row.version,
    features: Array.isArray(row.features) ? row.features as string[] : [],
    commands: Array.isArray(row.commands) ? row.commands as GameMode["commands"] : [],
    rules: Array.isArray(row.rules) ? row.rules as string[] : [],
    storeStatus: row.storeStatus === "live" ? "live" : "coming_soon",
    sortOrder: row.sortOrder,
    enabled: row.enabled,
  };
}

export const getGameModes = cache(loadGameModes);
async function loadGameModes(): Promise<GameMode[]> {
  const db = getDb();
  if (!db) return [];
  try {
    const rows = await db.select().from(schema.gameModes).where(eq(schema.gameModes.enabled, true)).orderBy(asc(schema.gameModes.sortOrder));
    return rows.map(toGameMode);
  } catch (error) {
    console.error("Failed to load game modes:", error);
    return [];
  }
}

export async function getAdminGameModes(): Promise<GameMode[]> {
  const db = getDb();
  if (!db) return [];
  try {
    const rows = await db.select().from(schema.gameModes).orderBy(asc(schema.gameModes.sortOrder));
    return rows.map(toGameMode);
  } catch (error) {
    console.error("Failed to load admin game modes:", error);
    return [];
  }
}

export const getGameMode = cache(loadGameMode);
async function loadGameMode(slug: string): Promise<GameMode | null> {
  const db = getDb();
  if (!db) return null;
  try {
    const [row] = await db.select().from(schema.gameModes).where(eq(schema.gameModes.slug, slug)).limit(1);
    return row && row.enabled ? toGameMode(row) : null;
  } catch (error) {
    console.error("Failed to load game mode:", error);
    return null;
  }
}

type NewsRow = typeof schema.newsArticles.$inferSelect;

const NEWS_ACCENTS: Accent[] = ["violet", "cyan", "gold", "green", "rose", "orange"];

/** Stable accent per article so a card does not change colour between renders. */
function accentFor(slug: string): Accent {
  let hash = 0;
  for (const ch of slug) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return NEWS_ACCENTS[hash % NEWS_ACCENTS.length];
}

/** One canonical automatic estimate for cards, listings, and article pages. */
function estimateNewsReadMinutes(content: string): number {
  const words = content.split(/\s+/).filter(Boolean).length;
  return Math.max(1, Math.round(words / 200));
}

/**
 * Live profile fields joined in by authorId. When present for an
 * "author"-mode article, these win over the article's own stored
 * authorName/authorAvatarUrl columns — those are a one-time snapshot from
 * whenever the publisher was last set, which goes stale the moment the
 * author uploads a new photo or switches to a Minecraft skin avatar (the old
 * file is deleted). Reading the live profile means the byline always shows
 * whatever the author currently has set, everywhere, without needing the
 * snapshot re-saved. Discord-imported articles have no linked authorId and
 * keep using the stored discordAuthor snapshot, same as before.
 */
type LiveAuthorProfile = { avatarUrl: string | null; displayName: string | null; username: string | null; role?: string | null; staffHidden?: boolean } | null;

/** Whether the joined author is staff hidden from the public (see publicRole). */
const LIVE_STAFF_HIDDEN = sql<boolean | null>`(select (u.raw_app_meta_data -> 'staff_public') = 'false'::jsonb from auth.users u where u.id = ${schema.newsArticles.authorId})`;

type BylineProfile = { avatarUrl: string | null; displayName: string | null; username: string; role: string | null; staffHidden: boolean };

/**
 * Profiles looked up by byline name, keyed lowercase.
 *
 * Articles imported from Discord carry no `author_id`, so the join on that
 * column resolves nothing for them — which is why their bylines fell back to a
 * stale avatar snapshot and rendered a monogram. Their stored `author_name` is
 * still a real site username (staff pick the publisher when reviewing the
 * import), and `profiles.username` is uniquely indexed, so matching on it is an
 * unambiguous 1:1 lookup rather than a guess.
 */
export async function profilesByBylineName(
  names: string[],
): Promise<Map<string, BylineProfile>> {
  const map = new Map<string, BylineProfile>();
  const wanted = [...new Set(names.map((n) => n.trim()).filter(Boolean))];
  if (wanted.length === 0) return map;

  const admin = getSupabaseAdmin();
  if (!admin) return map;
  try {
    const { data } = await admin
      .from("profiles")
      .select("user_id, username, display_name, avatar_url, role")
      .in("username", wanted);
    const hidden = await hiddenStaffIds((data ?? []).map((row) => String(row.user_id)));
    for (const row of data ?? []) {
      map.set(String(row.username).toLowerCase(), {
        avatarUrl: row.avatar_url ?? null,
        displayName: row.display_name ?? null,
        username: String(row.username),
        role: row.role ?? null,
        staffHidden: hidden.has(String(row.user_id)),
      });
    }
  } catch {
    // A byline avatar is cosmetic; never fail article loading over it.
  }
  return map;
}

/** A byline never names the internal Web Dev rank or a hidden staff member's; they publish as "News Publisher". */
export function bylineRole(role: string, staffHidden = false): string {
  return publicRole(role, staffHidden) === role ? roleLabel(role) : "News Publisher";
}

/** A stored byline label, or undefined when it names the internal rank (older snapshots did). */
export function publicRoleLabel(label: string | null): string | undefined {
  if (!label) return undefined;
  return label === roleLabel(INTERNAL_ROLE) ? undefined : label;
}

/**
 * `withBody: false` is for the listings (getNews): their cards and the sitemap
 * never render the article text, and it travels to client components, so the
 * paragraphs stay on the server. The text is still read for the read-time estimate.
 */
function toArticle(row: NewsRow, liveAuthor?: LiveAuthorProfile, { withBody = true }: { withBody?: boolean } = {}): NewsArticle {
  const normalised = (row.content ?? "").replace(/\r\n?/g, "\n");
  const body = withBody ? normalised.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean) : [];
  const published = row.publishedAt ?? row.createdAt;
  const publisherMode = row.publisherMode === "author" ? "author" : "team";
  const teamByline = publisherMode === "team";
  return {
    slug: row.slug,
    title: row.title,
    excerpt: row.excerpt ?? "",
    body,
    category: row.category,
    accent: accentFor(row.slug),
    date: published instanceof Date ? published.toISOString() : String(published),
    author: teamByline
      ? "Mazora Team"
      : (liveAuthor?.displayName || liveAuthor?.username) ?? (row.authorName ?? row.discordAuthor ?? "Mazora Team"),
    /*
      The role is resolved live for the same reason the name and avatar are: it
      is a snapshot, and a promotion leaves it naming a rank the author no
      longer holds. Twenty-nine imported articles carried "Community Member"
      for an account that is an owner.
    */
    authorRole: teamByline
      ? "Official Newsroom"
      : (liveAuthor?.role
          ? // normalizeRoleKey: profiles.role may still hold the legacy key until migration 055 (removable after).
          bylineRole(normalizeRoleKey(liveAuthor.role), liveAuthor.staffHidden)
          : (publicRoleLabel(row.authorRole) ?? publicRoleLabel(row.discordAuthorRole) ?? "News Publisher")),
    authorAvatar: teamByline
      ? (row.teamAvatarUrl ?? "/images/mazora-icon.png")
      : (liveAuthor?.avatarUrl ?? row.authorAvatarUrl ?? undefined),
    publisherMode,
    readMinutes: row.readTimeMinutes ?? estimateNewsReadMinutes(normalised),
    featuredImage: row.featuredImage ?? undefined,
  };
}

/** The columns a news listing reads: no ids, review state or Discord message refs. */
const NEWS_LIST_COLUMNS =
  "slug, title, excerpt, category, published_at, created_at, publisher_mode, author_id, author_name, author_role, author_avatar_url, discord_author, discord_author_role, team_avatar_url, read_time_minutes, featured_image";

/**
 * Every published article, for the listings (/news, the sitemap, the admin
 * count). `body` is always empty here: only the article page renders the text,
 * and it reads its own row through getArticle. The article text is not read at
 * all, except for the few rows with no stored read time (see below).
 */
export const getNews = cache(() => loadNews());

/** The newest `limit` published articles, for the home page's news board. */
export const getLatestNews = cache((limit: number) => loadNews(limit));

async function loadNews(limit?: number): Promise<NewsArticle[]> {
  const admin = getSupabaseAdmin();
  if (admin) {
    try {
      // The service-role client bypasses RLS, so the application must apply
      // the same publication embargo as the Drizzle path below, and in the
      // query so a limit counts only public rows. A row is public only once
      // its scheduled time arrives (null means publish now).
      const nowIso = new Date().toISOString();
      let query = admin
        .from("news_articles")
        .select(NEWS_LIST_COLUMNS)
        .eq("status", "published")
        .or(`published_at.is.null,published_at.lte.${nowIso}`)
        .order("published_at", { ascending: false });
      if (limit) query = query.limit(limit);
      const { data, error } = await query;
      if (!error && data) {
        const publicRows = data;
        // A listing needs the text only to estimate a read time the editor did
        // not set, so it is fetched for those rows alone rather than shipping
        // every article body into every listing render.
        const unestimated = publicRows.filter((row) => row.read_time_minutes == null).map((row) => String(row.slug));
        const contentBySlug = new Map<string, string>();
        if (unestimated.length) {
          const { data: bodies } = await admin.from("news_articles").select("slug, content").in("slug", unestimated);
          for (const row of bodies ?? []) contentBySlug.set(String(row.slug), String(row.content ?? ""));
        }
        // Live profile lookup, same reasoning as toArticle: author_name/
        // author_avatar_url are a one-time snapshot that goes stale the
        // moment the author changes their photo, so the current profile wins
        // whenever the article is linked to one.
        const authorIds = [...new Set(publicRows.map((row) => row.author_id).filter(Boolean))];
        const profileById = new Map<string, { avatar_url: string | null; display_name: string | null; username: string | null; role: string | null; staffHidden: boolean }>();
        if (authorIds.length) {
          const [{ data: profiles }, hidden] = await Promise.all([
            admin
              .from("profiles")
              .select("user_id, avatar_url, display_name, username, role")
              .in("user_id", authorIds),
            hiddenStaffIds(authorIds.map(String)),
          ]);
          for (const p of profiles ?? []) profileById.set(String(p.user_id), { ...p, staffHidden: hidden.has(String(p.user_id)) });
        }

        // Discord imports have no author_id, so the lookup above misses them
        // entirely. Fall back to matching their byline name against a username.
        const byName = await profilesByBylineName(
          publicRows
            .filter((row) => row.publisher_mode === "author" && !profileById.has(String(row.author_id ?? "")))
            .map((row) => String(row.author_name ?? "")),
        );

        return publicRows.map((row) => {
          // This hardcoded "team" used to ignore the row's real publisher_mode
          // entirely, so every article's byline read "Mazora Team" here even
          // when getArticle() (below, via toArticle) correctly showed the
          // individual author for the very same row. Mirror toArticle's logic
          // so the home/listing byline matches the article page.
          const publisherMode = row.publisher_mode === "author" ? "author" : "team";
          const teamByline = publisherMode === "team";
          const liveById = row.author_id ? profileById.get(String(row.author_id)) : undefined;
          const liveByName = byName.get(String(row.author_name ?? "").trim().toLowerCase());
          const liveProfile = liveById ?? (liveByName
            ? { avatar_url: liveByName.avatarUrl, display_name: liveByName.displayName, username: liveByName.username, role: liveByName.role, staffHidden: liveByName.staffHidden }
            : undefined);
          const content = (contentBySlug.get(String(row.slug)) ?? "").replace(/\r\n?/g, "\n");
          return {
            slug: String(row.slug),
            title: String(row.title),
            excerpt: String(row.excerpt ?? ""),
            body: [],
            category: String(row.category ?? "News"),
            accent: "violet",
            date: String(row.published_at ?? row.created_at ?? new Date().toISOString()),
            author: teamByline
              ? "Mazora Team"
              : String((liveProfile?.display_name || liveProfile?.username) ?? row.author_name ?? row.discord_author ?? "Mazora Team"),
            // The same guard as toArticle: the listing never names the Web Dev rank either.
            authorRole: teamByline
              ? "Official Newsroom"
              : (liveProfile?.role
                  ? // normalizeRoleKey: legacy key until migration 055 (removable after).
                  bylineRole(normalizeRoleKey(liveProfile.role), liveProfile.staffHidden)
                  : (publicRoleLabel(row.author_role ?? null) ?? publicRoleLabel(row.discord_author_role ?? null) ?? "News Publisher")),
            authorAvatar: teamByline
              ? (row.team_avatar_url ?? "/images/mazora-icon.png")
              : (liveProfile?.avatar_url ?? row.author_avatar_url ?? undefined),
            publisherMode,
            readMinutes: row.read_time_minutes == null
              ? estimateNewsReadMinutes(content)
              : Number(row.read_time_minutes),
            featuredImage: row.featured_image ?? undefined,
          };
        });
      }
    } catch {
      // Fallthrough
    }
  }

  const db = getDb();
  if (!db) return [];
  try {
    const listed = db
      .select({
        ...getTableColumns(schema.newsArticles),
        liveAvatarUrl: schema.profiles.avatarUrl,
        liveDisplayName: schema.profiles.displayName,
        liveUsername: schema.profiles.username,
        liveRole: schema.profiles.role,
        liveStaffHidden: LIVE_STAFF_HIDDEN,
      })
      .from(schema.newsArticles)
      .leftJoin(schema.profiles, eq(schema.newsArticles.authorId, schema.profiles.userId))
      .where(and(
        eq(schema.newsArticles.status, "published"),
        or(isNull(schema.newsArticles.publishedAt), lte(schema.newsArticles.publishedAt, new Date())),
      ))
      .orderBy(sql`coalesce(${schema.newsArticles.publishedAt}, ${schema.newsArticles.createdAt}) desc`);
    const rows = await (limit ? listed.limit(limit) : listed);
    // Same byline-name fallback as the Supabase path above, for the rows the
    // authorId join could not resolve (Discord imports).
    const byName = await profilesByBylineName(
      rows.filter((r) => r.publisherMode === "author" && !r.liveAvatarUrl).map((r) => String(r.authorName ?? "")),
    );
    return rows.map((row) => {
      const fallback = byName.get(String(row.authorName ?? "").trim().toLowerCase());
      return toArticle(row, {
        avatarUrl: row.liveAvatarUrl ?? fallback?.avatarUrl ?? null,
        displayName: row.liveDisplayName ?? fallback?.displayName ?? null,
        username: row.liveUsername ?? fallback?.username ?? null,
        role: row.liveRole ?? fallback?.role ?? null,
        staffHidden: row.liveStaffHidden ?? fallback?.staffHidden ?? false,
      }, { withBody: false });
    });
  } catch {
    return [];
  }
}

export const getArticle = cache(loadArticle);
async function loadArticle(slug: string): Promise<NewsArticle | null> {
  const db = getDb();
  if (!db) return null;
  try {
    const [row] = await db
      .select({
        ...getTableColumns(schema.newsArticles),
        liveAvatarUrl: schema.profiles.avatarUrl,
        liveDisplayName: schema.profiles.displayName,
        liveUsername: schema.profiles.username,
        liveRole: schema.profiles.role,
        liveStaffHidden: LIVE_STAFF_HIDDEN,
      })
      .from(schema.newsArticles)
      .leftJoin(schema.profiles, eq(schema.newsArticles.authorId, schema.profiles.userId))
      .where(and(
        eq(schema.newsArticles.slug, slug),
        eq(schema.newsArticles.status, "published"),
        or(isNull(schema.newsArticles.publishedAt), lte(schema.newsArticles.publishedAt, new Date())),
      ))
      .limit(1);
    if (!row) return null;
    // Discord-imported articles carry no authorId, so resolve by byline name.
    const fallback = row.publisherMode === "author" && !row.liveAvatarUrl
      ? (await profilesByBylineName([String(row.authorName ?? "")])).get(
          String(row.authorName ?? "").trim().toLowerCase(),
        )
      : undefined;
    return toArticle(row, {
      avatarUrl: row.liveAvatarUrl ?? fallback?.avatarUrl ?? null,
      displayName: row.liveDisplayName ?? fallback?.displayName ?? null,
      username: row.liveUsername ?? fallback?.username ?? null,
      role: row.liveRole ?? fallback?.role ?? null,
      staffHidden: row.liveStaffHidden ?? fallback?.staffHidden ?? false,
    });
  } catch (error) {
    console.error("Failed to load article:", error);
    return null;
  }
}

export const getRelatedArticles = cache(loadRelatedArticles);
/**
 * Three most recent published articles in the same category, excluding the
 * article being read. Previously this loaded the ENTIRE news table via
 * getNews() and filtered in JS — every article page paid for a full-table
 * read to render three sidebar links. Query for exactly what is shown
 * instead, mirroring loadArticle's join and embargo clauses.
 */
async function loadRelatedArticles(slug: string, category: string): Promise<NewsArticle[]> {
  const db = getDb();
  if (!db) return [];
  try {
    const rows = await db
      .select({
        ...getTableColumns(schema.newsArticles),
        liveAvatarUrl: schema.profiles.avatarUrl,
        liveDisplayName: schema.profiles.displayName,
        liveUsername: schema.profiles.username,
        liveRole: schema.profiles.role,
        liveStaffHidden: LIVE_STAFF_HIDDEN,
      })
      .from(schema.newsArticles)
      .leftJoin(schema.profiles, eq(schema.newsArticles.authorId, schema.profiles.userId))
      .where(and(
        eq(schema.newsArticles.status, "published"),
        eq(schema.newsArticles.category, category),
        ne(schema.newsArticles.slug, slug),
        or(isNull(schema.newsArticles.publishedAt), lte(schema.newsArticles.publishedAt, new Date())),
      ))
      .orderBy(sql`coalesce(${schema.newsArticles.publishedAt}, ${schema.newsArticles.createdAt}) desc`)
      .limit(3);
    // Discord-imported articles carry no authorId; resolve by byline name,
    // same as loadNews above.
    const byName = await profilesByBylineName(
      rows.filter((r) => r.publisherMode === "author" && !r.liveAvatarUrl).map((r) => String(r.authorName ?? "")),
    );
    return rows.map((row) => {
      const fallback = byName.get(String(row.authorName ?? "").trim().toLowerCase());
      return toArticle(row, {
        avatarUrl: row.liveAvatarUrl ?? fallback?.avatarUrl ?? null,
        displayName: row.liveDisplayName ?? fallback?.displayName ?? null,
        username: row.liveUsername ?? fallback?.username ?? null,
        role: row.liveRole ?? fallback?.role ?? null,
        staffHidden: row.liveStaffHidden ?? fallback?.staffHidden ?? false,
      });
    });
  } catch (error) {
    console.error("Failed to load related articles:", error);
    return [];
  }
}

function toEventItem(r: typeof schema.events.$inferSelect, joined: number): EventItem {
  const startISO = r.startAt instanceof Date ? r.startAt.toISOString() : String(r.startAt);
  return {
    id: r.id,
    slug: r.slug,
    title: r.title,
    description: r.description ?? "",
    icon: "trophy",
    accent: "violet" as Accent,
    imageUrl: r.imageUrl,
    startISO,
    endISO: r.endAt ? (r.endAt instanceof Date ? r.endAt.toISOString() : String(r.endAt)) : startISO,
    status: effectiveEventStatus(r),
    mode: r.gameMode || "Survival SMP",
    prize: Array.isArray(r.rewards) && r.rewards[0] ? String(r.rewards[0]) : "Exclusive Rewards",
    joined,
    maxParticipants: r.maxParticipants ?? 100,
    requirements: ["Linked Minecraft account"],
    rewards: Array.isArray(r.rewards) ? (r.rewards as string[]) : [],
    rules: ["Fair play rules apply", "No unauthorized modifications"],
  };
}

/** Finished events a listing shows, newest first, so the page does not grow with every event ever held. */
const PAST_EVENTS_LIMIT = 60;

/**
 * Events that may still be live or upcoming: not marked completed or
 * cancelled, and not past their end (an event with no end stays live until
 * staff complete it). effectiveEventStatus has the final word on each row.
 */
const notFinished = sql`${schema.events.status} not in ('completed', 'cancelled')
  and (${schema.events.endAt} is null or ${schema.events.endAt} > now())`;

/**
 * Events for the listings, soonest first: every one not yet finished, plus the
 * most recent PAST_EVENTS_LIMIT finished ones (all of them for the sitemap).
 */
export async function getEvents({ allPast = false }: { allPast?: boolean } = {}): Promise<EventItem[]> {
  const db = getDb();
  if (!db) return [];
  try {
    const finished = db
      .select()
      .from(schema.events)
      .where(sql`not (${notFinished})`)
      .orderBy(desc(schema.events.startAt));
    const [current, past] = await Promise.all([
      db.select().from(schema.events).where(notFinished).orderBy(asc(schema.events.startAt)),
      allPast ? finished : finished.limit(PAST_EVENTS_LIMIT),
    ]);
    const rows = [...current, ...past].sort((a, b) => new Date(a.startAt).getTime() - new Date(b.startAt).getTime());
    return publishedEventItems(rows);
  } catch (error) {
    console.error("Failed to load events:", error);
    return [];
  }
}

/** Only events that may be live or upcoming, for the home page's "What's on". */
export async function getCurrentEvents(): Promise<EventItem[]> {
  const db = getDb();
  if (!db) return [];
  try {
    return await publishedEventItems(
      await db.select().from(schema.events).where(notFinished).orderBy(asc(schema.events.startAt)),
    );
  } catch (error) {
    console.error("Failed to load events:", error);
    return [];
  }
}

async function publishedEventItems(rows: Array<typeof schema.events.$inferSelect>): Promise<EventItem[]> {
  // Only statuses the admin form writes are published (see isKnownEventStatus).
  const published = rows.filter((r) => isKnownEventStatus(r.status));
  const joined = await getRegistrationCounts(published.map((r) => r.id));
  return published.map((r) => toEventItem(r, joined.get(r.id) ?? 0));
}

export async function getEvent(slug: string): Promise<EventItem | null> {
  const db = getDb();
  if (!db) return null;
  try {
    const [r] = await db
      .select()
      .from(schema.events)
      .where(eq(schema.events.slug, slug))
      .limit(1);
    if (!r || !isKnownEventStatus(r.status)) return null;
    const joined = await getRegistrationCounts([r.id]);
    return toEventItem(r, joined.get(r.id) ?? 0);
  } catch {
    return null;
  }
}

/**
 * The community rulebook, edited by staff at /admin/rules. Categories keep their
 * own updated stamp (bumped by a trigger when their rules change), so the public
 * "last updated" date reflects real edits.
 */
export async function getRules(): Promise<RuleCategory[]> {
  const db = getDb();
  if (!db) return [];
  try {
    const [categories, allRules] = await Promise.all([
      db.select().from(schema.ruleCategories).orderBy(asc(schema.ruleCategories.sortOrder)),
      db
        .select()
        .from(schema.rules)
        .where(eq(schema.rules.enabled, true))
        .orderBy(asc(schema.rules.sortOrder)),
    ]);

    return categories.map((c) => ({
      slug: c.slug,
      name: c.name,
      icon: c.icon ?? "Shield",
      updated: c.updatedAt instanceof Date ? c.updatedAt.toISOString() : String(c.updatedAt),
      items: allRules
        .filter((r) => r.categoryId === c.id)
        .map((r) => ({ title: r.title, body: r.description ?? "" })),
    }));
  } catch (error) {
    console.error("Failed to load rules:", error);
    return [];
  }
}

// getStaff() lived here as a stub that always returned an empty array. Its only
// caller was the admin Staff board, which therefore reported "0 team members"
// while six people held staff ranks. The board now derives the team from
// account ranks (see @/lib/data/accounts), so the stub has no callers and has
// been removed rather than left to mislead the next reader.

/** The gallery page shows one grid with no pager: featured first, then the newest. */
const GALLERY_LIMIT = 200;

export async function getGallery(userId?: string | null): Promise<GalleryImage[]> {
  const db = getDb();
  if (!db) return [];
  try {
    const rows = await db
      .select({
        id: schema.galleryImages.id,
        title: schema.galleryImages.title,
        description: schema.galleryImages.description,
        imageUrl: schema.galleryImages.imageUrl,
        thumbnailUrl: schema.galleryImages.thumbnailUrl,
        category: schema.galleryImages.category,
        authorName: schema.galleryImages.authorName,
        featured: schema.galleryImages.featured,
        likesCount: schema.galleryImages.likesCount,
        createdAt: schema.galleryImages.createdAt,
        userMinecraft: schema.profiles.username,
      })
      .from(schema.galleryImages)
      .leftJoin(schema.profiles, eq(schema.galleryImages.authorId, schema.profiles.userId))
      .where(eq(schema.galleryImages.status, "published"))
      .orderBy(desc(schema.galleryImages.featured), desc(schema.galleryImages.createdAt))
      .limit(GALLERY_LIMIT);

    let likedSet = new Set<string>();
    if (userId && rows.length) {
      const likes = await db
        .select({ imageId: schema.galleryLikes.imageId })
        .from(schema.galleryLikes)
        .where(and(
          eq(schema.galleryLikes.userId, userId),
          inArray(schema.galleryLikes.imageId, rows.map((r) => r.id)),
        ));
      likedSet = new Set(likes.map((l) => l.imageId));
    }

    return rows.map((r) => ({
      id: r.id,
      title: r.title,
      description: r.description,
      imageUrl: r.imageUrl,
      thumbnailUrl: r.thumbnailUrl || r.imageUrl,
      category: r.category,
      author: r.userMinecraft || r.authorName || "Mazora Member",
      featured: r.featured,
      likesCount: r.likesCount ?? 0,
      hasLiked: likedSet.has(r.id),
      createdAt: r.createdAt instanceof Date ? r.createdAt.toISOString() : String(r.createdAt),
    }));
  } catch (error) {
    console.error("Failed to load gallery:", error);
    return [];
  }
}
