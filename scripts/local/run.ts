/**
 * A complete local copy of the site's backend, for trying things without
 * touching the live one.
 *
 *   npm run local:db     start Supabase in Docker, apply any new migrations, add sample data
 *   npm run local:dev    run the site on http://localhost:3100 against it
 *   npm run local:stop   stop it (the data is kept; add -- --delete to remove it)
 *
 * It has its own ports and its own folder, .supabase-local, which is not linked
 * to any project: nothing here can reach the live database, and no value is
 * read from .env. Discord, Resend and Redis are simply not configured.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createClient } from "@supabase/supabase-js";
import postgres from "postgres";
import { PUSHED_CHANGES } from "../db-test/pushed-changes";
import { blankSettings } from "../lib/local-env";

process.chdir(fileURLToPath(new URL("../../", import.meta.url)));
const FOLDER = ".supabase-local";
const PROJECT = "mazora-local";
const SITE_PORT = 3100;
/** What the site does not need; leaving them out saves about 1 GB of memory. */
const UNUSED = "edge-runtime,logflare,vector,imgproxy,supavisor";

function run(command: string, args: string[], options: { env?: NodeJS.ProcessEnv; quiet?: boolean; shell?: boolean } = {}): string {
  const result = spawnSync(options.shell ? [command, ...args].join(" ") : command, options.shell ? [] : args, {
    shell: options.shell ?? false,
    env: options.env ?? process.env,
    encoding: "utf8",
    stdio: ["ignore", options.quiet ? "pipe" : "inherit", "inherit"],
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} ${args[0]} failed.`);
  return result.stdout ?? "";
}
// On Windows the command is a .cmd file, which only a shell can start. Every argument is fixed.
const supabase = (args: string[], quiet = false) =>
  run("supabase", [...args, "--workdir", FOLDER], { quiet, shell: process.platform === "win32" });

/** The project's own Supabase settings, moved to free ports under another name. */
function writeConfig(): void {
  const config = readFileSync("supabase/config.toml", "utf8")
    .replace(/^project_id = .*/m, `project_id = "${PROJECT}"`)
    .replace(/\b543(2\d)\b/g, "564$1")
    .replace(/(127\.0\.0\.1|localhost):3000/g, `localhost:${SITE_PORT}`);
  mkdirSync(`${FOLDER}/supabase`, { recursive: true });
  writeFileSync(`${FOLDER}/supabase/config.toml`, config);
}

interface Stack { api: string; db: string; publishable: string; secret: string }

function stack(): Stack {
  const printed = supabase(["status", "-o", "env"], true);
  const value = (name: string) => new RegExp(`^${name}="?([^"\\r\\n]+)`, "m").exec(printed)?.[1] ?? "";
  const found = {
    api: value("API_URL"),
    db: value("DB_URL"),
    publishable: value("PUBLISHABLE_KEY") || value("ANON_KEY"),
    secret: value("SECRET_KEY") || value("SERVICE_ROLE_KEY"),
  };
  for (const url of [found.api, found.db]) {
    if (!["127.0.0.1", "localhost"].includes(new URL(url).hostname)) throw new Error("The local Supabase did not give a local address.");
  }
  return found;
}

function siteEnv(local: Stack): NodeJS.ProcessEnv {
  return {
    ...process.env,
    ...blankSettings(),
    DATABASE_URL: local.db,
    NEXT_PUBLIC_SUPABASE_URL: local.api,
    NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: local.publishable,
    SUPABASE_SECRET_KEY: local.secret,
    NEXT_PUBLIC_SITE_URL: `http://localhost:${SITE_PORT}`,
    MFA_RECOVERY_PEPPER: "local-only-not-a-secret-0123456789abcdef",
    CRON_SECRET: "local-only-not-a-secret-0123456789abcdef",
    MAZORA_LAUNCH_MODE: "false",
    NEXT_TELEMETRY_DISABLED: "1",
  };
}

async function migrate(url: string): Promise<void> {
  const db = postgres(url, { max: 1, onnotice: () => {} });
  try {
    await db.unsafe(`
      create schema if not exists local_setup;
      create table if not exists local_setup.migrations (version text primary key, applied_at timestamptz not null default now());
      -- As on the live project, which predates Supabase's "nothing is exposed by default".
      alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
      alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
      alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;`);
    const done = new Set((await db`select version from local_setup.migrations`).map((row) => row.version as string));
    const files = readdirSync("supabase/migrations").filter((file) => file.endsWith(".sql") && !done.has(file)).sort();
    for (const file of files) {
      try {
        const pushed = PUSHED_CHANGES[file.slice(0, 3)];
        if (pushed) await db.unsafe(pushed);
        await db.unsafe(readFileSync(`supabase/migrations/${file}`, "utf8"));
        await db`insert into local_setup.migrations (version) values (${file})`;
      } catch (error) {
        throw new Error(`${file}: ${error instanceof Error ? error.message : error}`);
      }
    }
    console.log(files.length ? `Applied ${files.length} migrations.` : "Migrations are up to date.");
  } finally {
    await db.end();
  }
}

/** Random each run; the fixed characters meet the password rules in config.toml. */
function newSamplePassword(): string {
  return ["A", "a", "1", "!", randomBytes(12).toString("hex")].join("");
}

/** The catalogue, the rulebook and one account of each kind, added once. */
async function addSamples(local: Stack): Promise<void> {
  const file = `${FOLDER}/accounts.txt`;
  if (existsSync(file)) return;
  const env = siteEnv(local);
  for (const script of ["scripts/seed-store.ts", "scripts/seed-rules.ts"]) run(process.execPath, ["--import", "tsx", script], { env });

  const admin = createClient(local.api, local.secret, { auth: { persistSession: false, autoRefreshToken: false } });
  const db = postgres(local.db, { max: 1 });
  const lines = ["Made-up accounts for the local site only.", ""];
  try {
    for (const [username, role] of [["OwnerAlex", "owner"], ["StaffAlex", "moderator"], ["Steve_42", "member"]] as const) {
      const email = `${username.toLowerCase()}@example.com`;
      const password = newSamplePassword();
      const { data, error } = await admin.auth.admin.createUser({
        email, password, email_confirm: true, app_metadata: { role }, user_metadata: { username, display_name: username },
      });
      if (error) throw error;
      await db`update public.profiles set role = ${role} where user_id = ${data.user.id}`;
      lines.push(`${role.padEnd(10)} ${email.padEnd(26)} ${password}`);
    }
  } finally {
    await db.end();
  }
  writeFileSync(file, `${lines.join("\n")}\n`);
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  if (command === "db") {
    writeConfig();
    supabase(["start", "-x", UNUSED], true);
    const local = stack();
    await migrate(local.db);
    await addSamples(local);
    console.log(`\nDatabase   ${local.db}\nStudio     http://127.0.0.1:56423\nEmails     http://127.0.0.1:56424\nAccounts   ${FOLDER}/accounts.txt\n\nNow run: npm run local:dev`);
  } else if (command === "dev") {
    run(process.execPath, ["node_modules/next/dist/bin/next", "dev", "-p", String(SITE_PORT)], { env: siteEnv(stack()) });
  } else if (command === "stop") {
    supabase(["stop", ...(rest.includes("--delete") ? ["--no-backup"] : [])]);
    if (rest.includes("--delete")) console.log(`Data removed. Delete ${FOLDER} too before starting again.`);
  } else {
    throw new Error("Use one of: npm run local:db, local:dev, local:stop.");
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
