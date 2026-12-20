/** Made-up accounts, and stand-ins for every outside service. Import this first. */
import { randomUUID } from "node:crypto";
import postgres from "postgres";

const SUPABASE = "https://project.example.com";
Object.assign(process.env, {
  NEXT_PUBLIC_SUPABASE_URL: SUPABASE,
  SUPABASE_SECRET_KEY: "sb_secret_made_up_for_tests",
  RESEND_API_KEY: "made-up-for-tests",
  MAIL_FROM: "Mazora <noreply@example.com>",
});

/** Runs SQL directly, outside the app's own pool. */
export const sql = postgres(process.env.DATABASE_URL!, { max: 4, onnotice: () => {} });

interface Outside {
  /** Runs before each answer: return a Response to replace it, or throw to time out. */
  intercept: ((url: URL, method: string, body: unknown) => Promise<Response | void> | Response | void) | null;
  emails: { key: string | null; to: string }[];
  /** Objects in the profile-avatars bucket, by path. */
  files: Set<string>;
}
export const outside: Outside = { intercept: null, emails: [], files: new Set() };

export const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

async function authUser(id: string) {
  const [row] = await sql`select id, email, raw_app_meta_data, raw_user_meta_data from auth.users where id = ${id}`;
  return row
    ? { id: row.id, email: row.email, aud: "authenticated", app_metadata: row.raw_app_meta_data, user_metadata: row.raw_user_meta_data }
    : null;
}

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const request = new Request(input, init);
  const url = new URL(request.url);
  const isJson = (request.headers.get("content-type") ?? "").includes("json");
  const body = isJson ? await request.json().catch(() => null) : null;
  const replaced = await outside.intercept?.(url, request.method, body);
  if (replaced) return replaced;

  if (url.hostname === "api.resend.com") {
    outside.emails.push({ key: request.headers.get("idempotency-key"), to: (body as { to: string[] }).to[0]! });
    return reply({ id: randomUUID() });
  }
  const userId = /^\/auth\/v1\/admin\/users\/([0-9a-f-]{36})$/.exec(url.pathname)?.[1];
  if (url.origin === SUPABASE && userId) {
    if (request.method === "PUT") {
      const change = body as { app_metadata?: object; user_metadata?: object };
      // The auth server merges the top level and drops keys set to null.
      await sql`update auth.users set
        raw_app_meta_data = jsonb_strip_nulls(raw_app_meta_data || ${sql.json((change.app_metadata ?? {}) as never)}),
        raw_user_meta_data = jsonb_strip_nulls(raw_user_meta_data || ${sql.json((change.user_metadata ?? {}) as never)})
        where id = ${userId}`;
    }
    const user = await authUser(userId);
    return user ? reply(user) : reply({ message: "User not found" }, 404);
  }
  if (url.origin === SUPABASE && url.pathname.startsWith("/storage/v1/object/")) {
    const path = url.pathname.replace("/storage/v1/object/", "");
    if (path === "list/profile-avatars") {
      const { prefix, limit, offset } = body as { prefix: string; limit: number; offset: number };
      const folder = `${prefix}/`;
      const names = [...outside.files].filter((file) => file.startsWith(folder)).sort().map((file) => ({ name: file.slice(folder.length) }));
      return reply(names.slice(offset, offset + limit));
    }
    if (request.method === "DELETE") {
      for (const file of (body as { prefixes: string[] }).prefixes) outside.files.delete(file);
      return reply([]);
    }
    outside.files.add(path.replace("profile-avatars/", ""));
    return reply({ Key: path });
  }
  throw new Error(`Unexpected request in a test: ${request.method} ${url.origin}${url.pathname}`);
}) as typeof fetch;

let serial = 0;
/** A member (confirmed unless said otherwise) with the profile a sign-up makes. */
export async function member(options: { role?: string; confirmed?: boolean; createdAt?: string } = {}): Promise<string> {
  const id = randomUUID();
  const name = `Player_${++serial}_${id.slice(0, 4)}`;
  const role = options.role ?? "member";
  await sql`insert into auth.users (id, email, raw_app_meta_data, raw_user_meta_data, email_confirmed_at, created_at)
    values (${id}, ${`${name.toLowerCase()}@example.com`}, ${sql.json({ role })}, ${sql.json({ username: name })},
            ${options.confirmed === false ? null : new Date()}, ${options.createdAt ?? new Date().toISOString()})`;
  await sql`insert into public.profiles (user_id, username, display_name, role) values (${id}, ${name}, ${name}, ${role})
    on conflict (user_id) do update set role = excluded.role, username = excluded.username`;
  return id;
}

/** A promise opened from outside, to hold one side of a race still. */
export function gate(): { wait: Promise<void>; open: () => void } {
  let open = () => {};
  const wait = new Promise<void>((resolve) => { open = resolve; });
  return { wait, open };
}

/** Resolves once another connection is waiting for a lock, i.e. the race is really on. */
export async function someoneWaits(): Promise<void> {
  for (let i = 0; i < 100; i += 1) {
    const [row] = await sql`select count(*)::int as n from pg_stat_activity
      where datname = current_database() and wait_event_type = 'Lock'`;
    if (row!.n > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("Nothing waited for the lock.");
}
