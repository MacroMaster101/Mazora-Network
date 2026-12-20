import type { Metadata } from "next";
import { PLAY_PERMISSION_KEY } from "@/lib/auth/permissions";
import { requireModuleAccess } from "@/lib/auth/require-module";
import { getSessionUserId } from "@/lib/auth";
import { publicRole, roleLabel } from "@/lib/auth/roles";
import { hiddenStaffIds } from "@/lib/data/staff-visibility";
import { getPatchUpdates } from "@/lib/data/patches";
import { getFaqs } from "@/lib/data/faqs";
import { getPlayPageConfig } from "@/lib/data/play-page-config";
import { getServerAddresses } from "@/lib/data/site-settings";
import { DashHeader } from "@/components/dashboard/dash-ui";
import { PlayPageEditor } from "@/components/admin/play-page-editor";

export const metadata: Metadata = { title: "Play Page · Admin" };
export const dynamic = "force-dynamic";
export const revalidate = 0;

export default async function AdminPlayPage() {
  const session = await requireModuleAccess(PLAY_PERMISSION_KEY, "/admin/play");
  const [patches, faqs, config, serverAddresses] = await Promise.all([
    getPatchUpdates(),
    getFaqs(),
    getPlayPageConfig(),
    getServerAddresses(),
  ]);

  const userId = await getSessionUserId();
  const staffHidden = userId ? (await hiddenStaffIds([userId])).has(userId) : true;
  const currentUser = {
    name: session.displayName ?? session.username ?? "Mazora Team",
    // Saved onto patch notes the public reads: a rank kept off public pages posts as the team.
    role: session && publicRole(session.role, staffHidden) === session.role ? roleLabel(session.role) : "Official Team",
    avatarUrl: session?.avatarUrl || undefined,
  };

  return (
    <>
      <DashHeader
        title="Play Page Control Center"
        subtitle="Manage the join steps, real-time stats sync, Discord channel patch sync, and FAQ items. The server address is set in Site Settings."
      />
      <PlayPageEditor
        initialPatches={patches}
        initialFaqs={faqs}
        initialConfig={config}
        currentUser={currentUser}
        serverAddresses={serverAddresses}
      />
    </>
  );
}
