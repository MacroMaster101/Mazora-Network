/**
 * Bootstrap / manual role setter. Sets a user's role in Auth and in profiles via
 * the Supabase service-role key, and exits with an error unless both hold it. Use this to grant the FIRST web_dev/owner account,
 * after which roles are managed in-app at /admin/users.
 *
 * Usage: npm run role:set -- <email> <role>
 *   e.g. npm run role:set -- you@example.com web_dev
 */
import { createClient } from "@supabase/supabase-js";
import { supabaseSecretKey } from "../src/lib/supabase/secret-key";
import { setRoleEverywhere } from "./lib/set-role";

const ROLES = ["member", "sponsor", "vip", "helper", "moderator", "senior_moderator", "administrator", "owner", "web_dev"];

async function main() {
  const [email, role] = process.argv.slice(2);
  if (!email || !role) {
    console.error("Usage: npm run role:set -- <email> <role>");
    process.exit(1);
  }
  if (!ROLES.includes(role)) {
    console.error(`Invalid role "${role}". Valid: ${ROLES.join(", ")}`);
    process.exit(1);
  }

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const key = supabaseSecretKey();
  if (!url || !key) {
    console.error("NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SECRET_KEY (or SUPABASE_SERVICE_ROLE_KEY) must be set in .env.");
    process.exit(1);
  }

  const admin = createClient(url, key, { auth: { autoRefreshToken: false, persistSession: false } });

  // Find the user by email (paginate through users).
  let userId: string | undefined;
  let username: string | undefined;
  for (let page = 1; page <= 20 && !userId; page++) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 200 });
    if (error) { console.error(error.message); process.exit(1); }
    const match = data.users.find((u) => u.email?.toLowerCase() === email.toLowerCase());
    if (match) { userId = match.id; username = String(match.user_metadata?.username ?? ""); }
    if (data.users.length < 200) break;
  }
  if (!userId) { console.error(`No user found with email ${email}.`); process.exit(1); }

  await setRoleEverywhere(admin, userId, role);

  console.log(`Set ${email}${username ? ` (${username})` : ""} to role "${role}".`);
  process.exit(0);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
