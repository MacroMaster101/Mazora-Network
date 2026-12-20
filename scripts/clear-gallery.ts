/**
 * Remove the demo entries scripts/seed-gallery.ts put in the gallery, and the
 * likes on them. Anything a member uploaded is left alone.
 *
 * Prints what it would delete; deletes only when told which database it is:
 *   npx tsx --env-file=.env scripts/clear-gallery.ts
 *   npx tsx --env-file=.env scripts/clear-gallery.ts --confirm="<database it printed>"
 */
import postgres from "postgres";
import { confirmedTarget, deleteSeedRows, findSeedRows } from "./lib/demo-gallery";

async function main() {
  const url = process.env.DATABASE_URL?.trim();
  if (!url) throw new Error("DATABASE_URL is not set in .env.");

  const { target, confirmed } = confirmedTarget(url, process.argv.slice(2));
  const sql = postgres(url, { prepare: false, max: 1 });
  try {
    if (!confirmed) {
      const rows = await findSeedRows(sql);
      console.log(`Database: ${target}`);
      console.log(`Preview only. ${rows.length} demo entries would be deleted:`);
      for (const row of rows) console.log(`  - ${row.title}`);
      console.log(`\nMember uploads are never touched. To go ahead, run again with:\n  --confirm="${target}"`);
      return;
    }

    const removed = await sql.begin((tx) => deleteSeedRows(tx));
    console.log(`✓ Removed ${removed.images} demo entries and ${removed.likes} likes on them.`);
  } finally {
    await sql.end();
  }
}

main().catch((error) => {
  console.error("Nothing was deleted:");
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
