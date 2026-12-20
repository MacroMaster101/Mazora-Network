"use server";

import { eq } from "drizzle-orm";
import { revalidatePath, revalidateTag } from "next/cache";
import { PUBLIC_ROSTER_TAG, usernameForUser } from "@/lib/data/accounts";
import type { Role } from "@/lib/types";
import { canGrantRank, canManageRank, getSession, getSessionUserId, isRoleKey, isStaff, roleKeys, roleLabel } from "@/lib/auth";
import { normalizeRoleKey, roleDef } from "@/lib/auth/role-catalog-core";
import { canAssignRoles } from "@/lib/auth/permissions";
import { isPendingInvite } from "@/lib/auth/pending-invite";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { getDb, schema } from "@/lib/db/client";
import { applyRoleChange, openRoleChange, reportUnsettledRole, type RoleAuthStore } from "@/lib/auth/role-change";

// "guest" is a system state, not an assignable rank — never a valid target here.
// Stored roles pass through normalizeRoleKey (legacy "it" → "web_dev") until
// migration 055 has run everywhere; the alias is removable after that.
function safeRole(value: unknown): Role | null {
  const role = normalizeRoleKey(value);
  return isRoleKey(role) && role !== "guest" ? role : null;
}

const ROLE_BUSY = "This account's role is being changed right now. Try again in a couple of minutes.";

/**
 * Change a user's role. Needs the Assign roles permission (canAssignRoles —
 * Owner and Web Dev always, plus any role granted it on the Permissions page),
 * checked first; then the rank limits apply to everyone:
 *  - actor cannot assign a role at or above their own rank (canGrantRank)
 *  - actor cannot modify a user at or above their own rank (canManageRank)
 *  - the top rank (Web Dev) is exempt from both, so it can act on its peers
 *  - actor cannot change their own role
 * Writes app_metadata.role and profiles.role and audit-logs the change, through
 * applyRoleChange, which only reports success once both have been read back.
 * Setting the role again is also how an unsettled change is reconciled.
 */
export async function changeUserRole(input: {
  userId: string;
  newRole: Role;
}): Promise<{ ok: boolean; message: string }> {
  const session = await getSession();
  const actorId = await getSessionUserId();
  if (!session || !actorId || !(await canAssignRoles(session, actorId))) {
    return { ok: false, message: "You do not have permission to assign roles." };
  }

  const newRole = safeRole(input.newRole);
  if (!newRole) return { ok: false, message: "Invalid role." };

  // Account ids are immutable; usernames are not. Comparing the target's
  // user_metadata username with session.username allowed the top rank to
  // change its own role whenever its editable profile username differed from
  // the auth metadata (or the metadata had no username at all).
  if (actorId === input.userId) {
    return { ok: false, message: "You cannot change your own role." };
  }

  const admin = getSupabaseAdmin();
  if (!admin) return { ok: false, message: "Server is not configured for role changes." };
  const db = getDb();
  if (!db) return { ok: false, message: "The role database is not configured. No changes were made." };

  const { data: target, error: getErr } = await admin.auth.admin.getUserById(input.userId);
  if (getErr || !target?.user) return { ok: false, message: "User not found." };

  const currentRole = safeRole(target.user.app_metadata?.role) ?? "member";
  const [profile] = await db
    .select({ role: schema.profiles.role })
    .from(schema.profiles)
    .where(eq(schema.profiles.userId, input.userId))
    .limit(1);
  const profileRole = safeRole(profile?.role);
  let unsettled;
  try {
    unsettled = await openRoleChange(db, input.userId);
  } catch (error) {
    console.error("Unsettled role changes could not be read", error);
    return { ok: false, message: "The role database could not be read. No changes were made." };
  }
  if (unsettled?.running) return { ok: false, message: ROLE_BUSY };
  // A mismatch is only workable when a change that broke off explains it; then
  // setting the role again settles it, under the rank limits for BOTH roles.
  if (!profileRole || (profileRole !== currentRole && !unsettled)) {
    return {
      ok: false,
      message: "This account's role records are out of sync. A Web Dev needs to set the role with npm run role:set first.",
    };
  }

  // Rank rules live in canManageRank/canGrantRank so the Users board, the Staff
  // board and the invite flow cannot drift apart. The top rank may act on its
  // peers; everyone else is limited to ranks strictly below their own.
  if (!canManageRank(session.role, currentRole) || !canManageRank(session.role, profileRole)) {
    return { ok: false, message: "You cannot change a user at or above your rank." };
  }
  if (!canGrantRank(session.role, newRole)) {
    return { ok: false, message: "You cannot assign a role at or above your own rank." };
  }
  const wasStaff = isStaff(currentRole);
  const becomesStaff = isStaff(newRole);
  // An unconfirmed self-registration may belong to whoever typed that address
  // into the sign-up form, with their own password: staff rank would pass to
  // them once the real owner confirms the email. A staff-created pending invite
  // is the one unconfirmed account that is safe, and demotions or moves between
  // non-staff roles never grant anything, so only a staff target is refused.
  if (becomesStaff && !target.user.email_confirmed_at && !isPendingInvite(target.user)) {
    return {
      ok: false,
      message: "This account has not confirmed its email yet. Ask them to confirm it before giving it a staff rank.",
    };
  }
  // Only a role that shows on Our Team defaults its holders to public; a staff
  // role hidden from the team (Web Dev, or a custom one) defaults them hidden.
  const newShowsOnTeam = roleDef(newRole)?.showOnTeam ?? false;
  const wasPublicStaff = wasStaff && (roleDef(currentRole)?.showOnTeam ?? false);
  const becomesPublicStaff = becomesStaff && newShowsOnTeam;
  // Only the keys being changed: the auth server merges top-level keys, and a
  // copy read earlier could write back an old value set since (another change).
  const appMetadata: Record<string, unknown> = {
    role: newRole,
    // A first promotion onto the staff ladder automatically publishes the
    // member. Later staff-to-staff rank changes preserve their chosen state.
    ...(becomesStaff && !newShowsOnTeam
      ? { staff_public: false }
      : becomesPublicStaff && !wasPublicStaff
        ? { staff_public: true }
        : {}),
  };
  // Null removes a key, so one that was never set goes back to not being set.
  const previousAppMetadata = Object.fromEntries(
    Object.keys(appMetadata).map((key) => [key, target.user.app_metadata?.[key] ?? null]),
  );

  const audit = {
    actorId,
    action: "roles.assign",
    targetType: "user",
    targetId: input.userId,
    metadata: {
      username: await usernameForUser(input.userId, target.user),
      email: target.user.email ?? null,
      from: currentRole,
      to: newRole,
      by: session.username,
      ...(unsettled ? { reconciled: true } : {}),
    },
  };

  const authStore: RoleAuthStore = {
    async read(userId) {
      const { data, error } = await admin.auth.admin.getUserById(userId);
      if (error || !data?.user) throw error ?? new Error("The account could not be read.");
      const role = data.user.app_metadata?.role;
      return typeof role === "string" ? role : null;
    },
    async write(userId, changes) {
      const { error } = await admin.auth.admin.updateUserById(userId, { app_metadata: changes });
      if (error) console.error("Auth refused a role update", error.message);
      return !error;
    },
  };

  const ladder = roleKeys();
  const storedAuthRole = target.user.app_metadata?.role;
  const change = {
    userId: input.userId,
    actorId,
    seen: { auth: typeof storedAuthRole === "string" ? storedAuthRole : null, profile: profile?.role ?? null },
    to: newRole,
    demotion: ladder.indexOf(newRole) < ladder.indexOf(currentRole),
    appMetadata,
    previousAppMetadata,
    audit,
  };

  let outcome;
  try {
    outcome = await applyRoleChange(db, authStore, change);
  } catch (error) {
    // Only opening the change can throw, and nothing is written before that.
    console.error("The role change could not be started", error);
    return { ok: false, message: "The role change could not be started. No changes were made." };
  }
  if (outcome === "busy") return { ok: false, message: ROLE_BUSY };
  if (outcome === "stale") return { ok: false, message: "This account's role just changed. Refresh and try again." };
  if (outcome === "reverted") return { ok: false, message: "Failed to update role. No changes were kept." };
  if (outcome === "uncertain") {
    await reportUnsettledRole(db, change);
    revalidatePath("/admin/users");
    revalidatePath("/admin/staff");
    return {
      ok: false,
      message: "The role change could not be confirmed. The account has the lower role until you set its role again.",
    };
  }

  revalidatePath("/admin/users");
  revalidatePath("/admin/staff");
  revalidatePath("/staff");
  revalidateTag(PUBLIC_ROSTER_TAG);
  return { ok: true, message: `Role changed to ${roleLabel(newRole)}.` };
}
