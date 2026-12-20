import "server-only";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { schema, type Database } from "@/lib/db/client";
import { normalizeRoleKey, positionOf } from "@/lib/auth/role-catalog-core";

/**
 * Changing a role in both places it lives.
 *
 * Supabase Auth (app_metadata.role) decides what the site allows; profiles.role
 * decides what row level security allows. No transaction spans the two, so a
 * change is bracketed by a row in role_change_intents (migration 091): opened
 * before either store is touched, removed only once both have been read back and
 * agree. A worker that dies, or a store that cannot be put back, leaves the row
 * behind, and until it is settled sessionRole() below gives the account the
 * lower of the two roles.
 */

/** Longer than a serverless function can run, so an older row has no worker. */
const INTENT_STALE = sql`interval '2 minutes'`;

/** The stored values, exactly as each store holds them. Null when it has none. */
export interface StoredRoles {
  auth: string | null;
  profile: string | null;
}

export interface RoleAuthStore {
  /** The role in Auth. Throws when Auth cannot be read. */
  read(userId: string): Promise<string | null>;
  /** Merge these keys into app_metadata. False when Auth refused. */
  write(userId: string, appMetadata: Record<string, unknown>): Promise<boolean>;
}

export interface RoleChange {
  userId: string;
  actorId: string;
  /** What the caller saw when it checked ranks. Anything else now is "stale". */
  seen: StoredRoles;
  to: string;
  demotion: boolean;
  appMetadata: Record<string, unknown>;
  /** Puts back what appMetadata changed. */
  previousAppMetadata: Record<string, unknown>;
  audit: typeof schema.auditLogs.$inferInsert;
}

/**
 *  - applied: both stores hold the new role and the audit entry is written;
 *  - reverted: it failed and both stores verifiably hold the old role;
 *  - stale: someone changed the role first, nothing was written;
 *  - busy: another change for this account is running, nothing was written;
 *  - uncertain: the stores could not be settled. The intent row stays.
 */
export type RoleChangeOutcome = "applied" | "reverted" | "stale" | "busy" | "uncertain";

const same = (a: string | null, b: string | null) => normalizeRoleKey(a) === normalizeRoleKey(b);
const lower = (a: string, b: string) => (positionOf(a) <= positionOf(b) ? a : b);

async function readProfileRole(db: Database, userId: string): Promise<string | null> {
  const [row] = await db
    .select({ role: schema.profiles.role })
    .from(schema.profiles)
    .where(eq(schema.profiles.userId, userId))
    .limit(1);
  return row?.role ?? null;
}

/** True only when exactly the expected row changed. */
async function writeProfileRole(db: Database, userId: string, expected: string | null, role: string): Promise<boolean> {
  if (expected === null) return false;
  const rows = await db
    .update(schema.profiles)
    .set({ role })
    .where(and(eq(schema.profiles.userId, userId), eq(schema.profiles.role, expected)))
    .returning({ userId: schema.profiles.userId });
  return rows.length === 1;
}

async function attempt(label: string, work: () => Promise<boolean>): Promise<boolean> {
  try {
    return await work();
  } catch (error) {
    console.error(`Role change: ${label} failed`, error);
    return false;
  }
}

export async function applyRoleChange(db: Database, auth: RoleAuthStore, change: RoleChange): Promise<RoleChangeOutcome> {
  const { userId, seen, to } = change;
  const token = randomUUID();
  const from = lower(seen.auth ?? "member", seen.profile ?? "member");

  // One change per account: a live row refuses this one, an abandoned or
  // unsettled row is taken over, which is how staff reconcile an account.
  const opened = (await db.execute(sql`
    insert into public.role_change_intents as i (user_id, token, from_role, to_role, actor_id)
    values (${userId}::uuid, ${token}::uuid, ${from}, ${to}, ${change.actorId}::uuid)
    on conflict (user_id) do update
      set token = excluded.token, from_role = excluded.from_role, to_role = excluded.to_role,
          actor_id = excluded.actor_id, state = 'pending', started_at = now()
      where i.state = 'uncertain' or i.started_at < now() - ${INTENT_STALE}
    returning i.token`)) as unknown as unknown[];
  if (opened.length === 0) return "busy";

  const readBoth = async (): Promise<StoredRoles | null> => {
    try {
      const [inAuth, inProfile] = await Promise.all([auth.read(userId), readProfileRole(db, userId)]);
      return { auth: inAuth, profile: inProfile };
    } catch (error) {
      console.error("Role change: the stored roles could not be read", error);
      return null;
    }
  };
  const close = () => attempt("closing the intent", async () => {
    await db.execute(sql`delete from public.role_change_intents where user_id = ${userId}::uuid and token = ${token}::uuid`);
    return true;
  });
  const leaveUncertain = async (): Promise<RoleChangeOutcome> => {
    await attempt("marking the intent uncertain", async () => {
      await db.execute(sql`
        update public.role_change_intents set state = 'uncertain'
        where user_id = ${userId}::uuid and token = ${token}::uuid`);
      return true;
    });
    return "uncertain";
  };

  const consistent = same(seen.auth ?? "member", seen.profile);

  // The ranks were checked against `seen`, so it has to still be true now that
  // nobody else can change it.
  const before = await readBoth();
  if (!before || before.auth !== seen.auth || before.profile !== seen.profile) {
    // Nothing was written. An account that was already unsettled stays marked.
    if (!consistent) await leaveUncertain();
    else await close();
    return "stale";
  }

  const writeAuth = () => attempt("the Auth write", () => auth.write(userId, change.appMetadata));
  const writeProfile = () => attempt("the profile write", () => writeProfileRole(db, userId, seen.profile, to));
  // Privileges go down before they are announced and up only once both can follow.
  if (change.demotion) {
    if (await writeProfile()) await writeAuth();
  } else if (await writeAuth()) {
    await writeProfile();
  }

  // What the writes claimed is not trusted: a timeout can hide a write that landed.
  const after = await readBoth();
  if (after && same(after.auth, to) && same(after.profile, to)) {
    const record = () => db.transaction(async (tx) => {
      const closed = (await tx.execute(sql`
        delete from public.role_change_intents
        where user_id = ${userId}::uuid and token = ${token}::uuid returning user_id`)) as unknown as unknown[];
      if (closed.length !== 1) throw new Error("The role change was taken over before it finished.");
      await tx.insert(schema.auditLogs).values(change.audit);
      return true;
    });
    // Unrecorded is not done: the row stays, and so does the lower role.
    if ((await attempt("recording the change", record)) || (await attempt("recording the change again", record))) return "applied";
    return leaveUncertain();
  }

  await attempt("putting Auth back", () => auth.write(userId, change.previousAppMetadata));
  if (after?.profile !== seen.profile) {
    await attempt("putting the profile back", () => writeProfileRole(db, userId, to, seen.profile ?? "member"));
  }
  const restored = await readBoth();
  if (consistent && restored && same(restored.auth ?? "member", seen.auth ?? "member") && same(restored.profile, seen.profile)) {
    return (await close()) ? "reverted" : "uncertain";
  }
  return leaveUncertain();
}

/** An account's unsettled change. `running` while another request may still be on it. */
export async function openRoleChange(db: Database, userId: string): Promise<{ from: string; to: string; running: boolean } | null> {
  const [row] = (await db.execute(sql`
    select from_role, to_role, (state = 'pending' and started_at >= now() - ${INTENT_STALE}) as running
    from public.role_change_intents where user_id = ${userId}::uuid`)) as unknown as { from_role: string; to_role: string; running: boolean }[];
  return row ? { from: row.from_role, to: row.to_role, running: row.running } : null;
}

/**
 * The role a session gets: the one in Auth, or the lowest of the roles involved
 * while a change to this account is unsettled. A failed lookup keeps the Auth
 * role, as before this existed: it must not lock every staff member out.
 */
export async function sessionRole(db: Database | null, userId: string, authRole: string): Promise<string> {
  if (!db) return authRole;
  try {
    const open = await openRoleChange(db, userId);
    if (!open) return authRole;
    return [open.from, open.to].map((role) => String(normalizeRoleKey(role))).reduce(lower, authRole);
  } catch (error) {
    console.error("Unsettled role changes could not be checked", error);
    return authRole;
  }
}

/** Tell the Owner and Web Dev accounts, in the bell and the audit log. Best effort. */
export async function reportUnsettledRole(db: Database, change: Pick<RoleChange, "userId" | "audit">): Promise<void> {
  console.error("A role change is unsettled and needs an administrator", change.userId);
  await attempt("the audit entry for an unsettled change", async () => {
    await db.insert(schema.auditLogs).values({ ...change.audit, action: "roles.assign_unsettled" });
    return true;
  });
  await attempt("alerting administrators", async () => {
    await db.execute(sql`
      insert into public.notifications (user_id, title, message, category, href)
      select user_id, 'A role change needs attention',
             'A role change could not be completed or undone, so that account has been limited to the lower role. Open Users and set its role again.',
             'security', '/admin/users'
      from public.profiles
      where role in ('owner', 'web_dev') and account_status = 'active' and user_id <> ${change.userId}::uuid`);
    return true;
  });
}
