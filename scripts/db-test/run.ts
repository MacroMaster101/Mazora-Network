/**
 * npm run test:db — apply every migration to a brand-new database and run the
 * tests in this folder against it, then drop it.
 *
 *   docker run --rm -d --name mazora-test-db -e POSTGRES_PASSWORD=test -p 127.0.0.1:55432:5432 postgres:17
 *   TEST_DATABASE_URL=postgres://postgres:test@127.0.0.1:55432/postgres npm run test:db
 *
 * Only ever reads TEST_DATABASE_URL, and only accepts one on this machine, so it
 * cannot be pointed at a real project by a .env file.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import postgres from "postgres";
import { PUSHED_CHANGES } from "./pushed-changes";

const ROOT = new URL("../../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, ROOT), "utf8");

async function main(): Promise<number> {
  const configured = process.env.TEST_DATABASE_URL?.trim();
  if (!configured) throw new Error("Set TEST_DATABASE_URL to a disposable Postgres on this machine (see scripts/db-test/run.ts).");
  const url = new URL(configured);
  if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
    throw new Error(`Refusing to run on "${url.hostname}": these tests only run on this machine.`);
  }

  const name = `mazora_test_${randomBytes(4).toString("hex")}`;
  const server = postgres(configured, { max: 1, onnotice: () => {} });
  await server.unsafe(`create database ${name} template template0`);
  url.pathname = `/${name}`;

  try {
    const db = postgres(url.href, { max: 1, onnotice: () => {} });
    try {
      await db.unsafe(read("scripts/db-test/bootstrap.sql"));
      const files = readdirSync(new URL("supabase/migrations/", ROOT)).filter((file) => file.endsWith(".sql")).sort();
      for (const file of files) {
        try {
          const pushed = PUSHED_CHANGES[file.slice(0, 3)];
          if (pushed) await db.unsafe(pushed);
          await db.unsafe(read(`supabase/migrations/${file}`));
        } catch (error) {
          throw new Error(`${file}: ${error instanceof Error ? error.message : error}`);
        }
      }
      // 091 says it is safe to re-run.
      await db.unsafe(read("supabase/migrations/091_durable_alerts_orders_and_role_changes.sql"));
      console.log(`Applied ${files.length} migrations.`);
    } finally {
      await db.end();
    }

    // react-server makes the "server-only" marker importable, as in Next itself.
    const tests = spawnSync(
      process.execPath,
      ["--conditions=react-server", "--import", "tsx", "--test", "--test-concurrency=1", "scripts/db-test/*.test.ts"],
      {
        cwd: fileURLToPath(ROOT),
        stdio: "inherit",
        // Nothing else from this shell, so no real credentials reach the tests.
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          TEMP: process.env.TEMP,
          NODE_ENV: "test",
          DATABASE_URL: url.href,
        },
      },
    );
    return tests.status ?? 1;
  } finally {
    await server.unsafe(`drop database ${name} with (force)`);
    await server.end();
  }
}

main().then(
  (code) => { process.exitCode = code; },
  (error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  },
);
