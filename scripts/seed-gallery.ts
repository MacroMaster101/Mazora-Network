/**
 * Put the demo entries (scripts/lib/demo-gallery.ts) in the gallery, replacing
 * the ones from an earlier run. Anything a member uploaded is left alone.
 *
 * Prints what it would replace; writes only when told which database it is:
 *   npx tsx --env-file=.env scripts/seed-gallery.ts
 *   npx tsx --env-file=.env scripts/seed-gallery.ts --confirm="<database it printed>"
 */
import postgres from "postgres";
import { confirmedTarget, DEMO_GALLERY, deleteSeedRows, findSeedRows, insertSeedRows } from "./lib/demo-gallery";

async function main() {
  const url = process.env.DATABASE_URL?.trim();
  if (!url) throw new Error("DATABASE_URL is not set in .env.");

  const { target, confirmed } = confirmedTarget(url, process.argv.slice(2));
  const sql = postgres(url, { prepare: false, max: 1 });
  try {
    if (!confirmed) {
      const rows = await findSeedRows(sql);
      console.log(`Database: ${target}`);
      console.log(`Preview only. ${DEMO_GALLERY.length} demo entries would be added, replacing ${rows.length}:`);
      for (const row of rows) console.log(`  - ${row.title}`);
      console.log(`\nMember uploads are never touched. To go ahead, run again with:\n  --confirm="${target}"`);
      return;
    }

    const removed = await sql.begin(async (tx) => {
      const counts = await deleteSeedRows(tx);
      await insertSeedRows(tx);
      return counts;
    });
    console.log(`✓ Added ${DEMO_GALLERY.length} demo entries, replacing ${removed.images}.`);
  } finally {
    await sql.end();
  }
}

main().catch((error) => {
  console.error("Nothing was changed:");
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
