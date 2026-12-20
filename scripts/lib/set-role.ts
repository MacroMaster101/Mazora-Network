import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * Set a role in both places it lives, Auth and profiles, and confirm by reading
 * them back. Throws, saying what state the account is in, unless both hold it.
 */
export async function setRoleEverywhere(admin: SupabaseClient, userId: string, role: string): Promise<void> {
  const read = async () => {
    const [{ data, error }, profile] = await Promise.all([
      admin.auth.admin.getUserById(userId),
      admin.from("profiles").select("role").eq("user_id", userId).maybeSingle(),
    ]);
    if (error || !data?.user) throw new Error(`The account could not be read: ${error?.message ?? "not found"}`);
    if (profile.error) throw new Error(`The profile could not be read: ${profile.error.message}`);
    return { auth: (data.user.app_metadata?.role ?? null) as string | null, profile: (profile.data?.role ?? null) as string | null };
  };

  const before = await read();
  if (before.profile === null) {
    throw new Error("This account has no profile yet, so nothing was changed. Sign in with it once, then try again.");
  }

  const authWrite = await admin.auth.admin.updateUserById(userId, { app_metadata: { role } });
  if (authWrite.error) throw new Error(`Auth refused the change: ${authWrite.error.message}`);
  const profileWrite = await admin.from("profiles").update({ role }).eq("user_id", userId).select("user_id");

  const after = await read();
  if (profileWrite.error || profileWrite.data?.length !== 1 || after.auth !== role || after.profile !== role) {
    const undo = await admin.auth.admin.updateUserById(userId, { app_metadata: { role: before.auth } });
    const now = await read().catch(() => null);
    throw new Error(
      `The role was not set${profileWrite.error ? ` (${profileWrite.error.message})` : ""}. ` +
        (!undo.error && now && now.auth === before.auth && now.profile === before.profile
          ? "Both records are back to what they were."
          : `The two records now differ: Auth has "${now?.auth ?? "unknown"}", the profile has "${now?.profile ?? "unknown"}". Run this again.`),
    );
  }

  // This settles any change the website left unfinished (migration 091).
  const settled = await admin.from("role_change_intents").delete().eq("user_id", userId);
  if (settled.error) {
    throw new Error(
      `Both records hold "${role}", but an unfinished change could not be cleared (${settled.error.message}). ` +
        "If migration 091 is not applied yet, there is none to clear.",
    );
  }
}
