import type postgres from "postgres";

/** The gallery rows the seeder writes: the only rows either gallery script may delete. */
export const DEMO_GALLERY = [
  {
    title: "Dragon's Reach Mountain Citadel",
    description: "Built over 3 months by our senior builders. Features floating crystal towers, automated redstone bridges, and a custom dragon roost.",
    imageUrl: "/images/vote-midnight-citadel-v10.webp",
    category: "builds",
    authorName: "Mazora Network",
    status: "published",
    featured: true,
    likesCount: 142,
  },
  {
    title: "End Dragon Nether-Core Boss Raid",
    description: "Screen capture from last Saturday's community boss event! Over 45 players joined the raid to defeat the Nether-Core Titan.",
    imageUrl: "/images/newsroom-signal-depths-v1.webp",
    category: "events",
    authorName: "Vortex_Craft",
    status: "published",
    featured: true,
    likesCount: 98,
  },
  {
    title: "Celestial Nexus Main Lobby",
    description: "Our newly revamped spawn hub featuring interactive NPC portals, leaderboard pedestals, and dynamic seasonal lighting.",
    imageUrl: "/images/vote-rewards-sanctuary-v5.webp",
    category: "spawns",
    authorName: "Mazora Network",
    status: "published",
    featured: false,
    likesCount: 76,
  },
  {
    title: "Community Summer Fireworks Festival",
    description: "Captured during our annual summer event in the central town square. Thanks to everyone who brought custom fireworks!",
    imageUrl: "/images/mazora-community-hero.webp",
    category: "community",
    authorName: "StarGazer99",
    status: "published",
    featured: false,
    likesCount: 64,
  },
  {
    title: "Obsidian Fortress & Lava Moat",
    description: "Faction base built on the Survival realm with deep obsidian vaults and automated potion defense systems.",
    imageUrl: "/images/vote-reward-vault-v4.webp",
    category: "builds",
    authorName: "ShadowBuilder",
    status: "published",
    featured: false,
    likesCount: 45,
  },
  {
    title: "Wither Monarch Realm Battle",
    description: "Epic screenshot from the tier-5 Wither Boss encounter in the Nether Arena.",
    imageUrl: "/images/newsroom-signal-realm-v1.webp",
    category: "events",
    authorName: "EnderKnight",
    status: "published",
    featured: false,
    likesCount: 88,
  },
  {
    title: "Steampunk Airship Docks Hub",
    description: "Spawn dock built for the Skyblock realm with custom airships and warp portals.",
    imageUrl: "/images/vote-sanctuary-path-v9.webp",
    category: "spawns",
    authorName: "Mazora Network",
    status: "published",
    featured: false,
    likesCount: 53,
  },
  {
    title: "Guild House Meetup Selfie",
    description: "Squad photo after completing the Lifesteal Guild Hall construction project!",
    imageUrl: "/images/mazora-world-continuation.webp",
    category: "community",
    authorName: "PixelQueen",
    status: "published",
    featured: false,
    likesCount: 112,
  },
  {
    title: "Gothic Cathedral of the Void",
    description: "Detailed Gothic architecture featuring stained glass quartz windows and towering spires.",
    imageUrl: "/images/vote-sanctuary-continuation-v7.webp",
    category: "builds",
    authorName: "ArchitechtX",
    status: "published",
    featured: true,
    likesCount: 156,
  },
  {
    title: "Tournament Finals 1v1 PvP Arena",
    description: "Action shot from the monthly PvP championship match between EnderKnight and BladeMaster.",
    imageUrl: "/images/vote-mission-hero-v3.webp",
    category: "events",
    authorName: "Mazora Network",
    status: "published",
    featured: false,
    likesCount: 71,
  },
  {
    title: "Mystic Woodland Treehouse Village",
    description: "Interconnected giant jungle treehouses built entirely in Survival mode without flying commands.",
    imageUrl: "/images/vote-world-bg-v2.webp",
    category: "builds",
    authorName: "ForestElf",
    status: "published",
    featured: false,
    likesCount: 39,
  },
  {
    title: "Undersea Atlantis Portal Temple",
    description: "Glass dome subaquatic spawn temple with guardian monuments and prismarine pillars.",
    imageUrl: "/images/vote-reward-realm-v6.webp",
    category: "spawns",
    authorName: "AquaCrafter",
    status: "published",
    featured: false,
    likesCount: 61,
  },
  {
    title: "Ancient Ruin Portal Monument",
    description: "Explorer build featuring mossy stone bricks, custom skull decorations, and hidden loot vaults.",
    imageUrl: "/images/newsroom-header-continuation-v3.webp",
    category: "builds",
    authorName: "RuinHunter",
    status: "published",
    featured: false,
    likesCount: 52,
  },
  {
    title: "Pending Build Submission Demo",
    description: "A community player submission awaiting staff review in the admin panel queue.",
    imageUrl: "/images/vote-hero-bg-v2.webp",
    category: "builds",
    authorName: "NewbieBuilder",
    status: "pending",
    featured: false,
    likesCount: 0,
  },
];

type Sql = postgres.Sql | postgres.TransactionSql;

interface SeedRow {
  id: string;
  title: string;
}

/**
 * Rows that are provably the seeder's: same title, picture and author name as
 * an entry above, and no author account. A member's upload always has an
 * author_id, so it cannot match whatever it is called.
 */
export async function findSeedRows(sql: Sql, lock = false): Promise<SeedRow[]> {
  const rows = await sql<(SeedRow & { image_url: string; author_name: string | null })[]>`
    select id, title, image_url, author_name from public.gallery_images
    where author_id is null order by id ${lock ? sql`for update` : sql``}`;
  return rows
    .filter((row) => DEMO_GALLERY.some(
      (item) => item.title === row.title && item.imageUrl === row.image_url && item.authorName === row.author_name,
    ))
    .map(({ id, title }) => ({ id, title }));
}

/** Delete the seed rows and the likes on them. Call inside a transaction. */
export async function deleteSeedRows(tx: postgres.TransactionSql): Promise<{ images: number; likes: number }> {
  const ids = (await findSeedRows(tx, true)).map((row) => row.id);
  if (ids.length === 0) return { images: 0, likes: 0 };
  const likes = await tx`delete from public.gallery_likes where image_id in ${tx(ids)}`;
  const images = await tx`delete from public.gallery_images where id in ${tx(ids)} and author_id is null`;
  if (images.count !== ids.length) throw new Error("The gallery changed while it was being cleared. Nothing was deleted.");
  return { images: images.count, likes: likes.count };
}

export async function insertSeedRows(tx: postgres.TransactionSql): Promise<void> {
  for (const item of DEMO_GALLERY) {
    await tx`
      insert into public.gallery_images (title, description, image_url, category, author_name, status, featured, likes_count)
      values (${item.title}, ${item.description}, ${item.imageUrl}, ${item.category}, ${item.authorName}, ${item.status}, ${item.featured}, ${item.likesCount})`;
  }
}

/**
 * Which database a destructive script is pointed at, and whether the person
 * running it said so. `--confirm=<target>` has to repeat the name the preview
 * printed, so a leftover DATABASE_URL cannot be wiped by habit.
 */
export function confirmedTarget(databaseUrl: string, argv: string[]): { target: string; confirmed: boolean } {
  const url = new URL(databaseUrl);
  // The pooler host is shared between projects; the user name carries the project.
  const target = `${decodeURIComponent(url.username)}@${url.hostname}${url.pathname}`;
  return { target, confirmed: argv.includes(`--confirm=${target}`) };
}
