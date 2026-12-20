import { getDb, schema } from "@/lib/db/client";
import type { PatchUpdate } from "@/lib/types";
import { and, eq, isNull, lte, or, sql } from "drizzle-orm";
import {
  fetchChannelMessages,
  fetchGuildRoles,
  getDiscordBotToken,
  getDiscordGuildId,
  type DiscordMessage,
  type DiscordRole,
} from "@/lib/discord";
import { profilesByBylineName, publicRoleLabel } from "@/lib/data/content";
import { INTERNAL_ROLE, isStaff, normalizeRoleKey } from "@/lib/auth/roles";

function discordAvatarUrl(message: DiscordMessage, guildId?: string | null): string | undefined {
  const userId = message.author?.id;
  if (!userId) return undefined;
  if (guildId && message.member?.avatar) {
    return `https://cdn.discordapp.com/guilds/${guildId}/users/${userId}/avatars/${message.member.avatar}.webp?size=128`;
  }
  if (message.author.avatar) {
    return `https://cdn.discordapp.com/avatars/${userId}/${message.author.avatar}.webp?size=128`;
  }
  try {
    const defaultIndex = Number((BigInt(userId) >> BigInt(22)) % BigInt(6));
    return `https://cdn.discordapp.com/embed/avatars/${defaultIndex}.png`;
  } catch {
    return undefined;
  }
}

function discordRoleLabel(message: DiscordMessage, roles: DiscordRole[]): string {
  const roleIds = new Set(message.member?.roles ?? []);
  const highestRole = roles
    .filter((role) => role.name !== "@everyone" && roleIds.has(role.id))
    .sort((a, b) => b.position - a.position)[0];
  return highestRole?.name || (message.author.bot ? "Discord Bot" : "Owner");
}

/** Remove Discord Markdown fences without losing text placed beside a fence. */
function cleanDiscordPatchLine(line: string): string {
  return line
    .trim()
    .replace(/^```\s*/, "")
    .replace(/\s*```$/, "")
    .trim();
}

function profileRoleLabel(role?: string | null): string | undefined {
  // Patch notes are public: the internal Web Dev rank is never named.
  if (!role || role === INTERNAL_ROLE) return undefined;
  return role
    .split("_")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

async function enrichPatchAuthors(
  patches: PatchUpdate[],
  preferWebsiteProfile = false,
): Promise<PatchUpdate[]> {
  const profiles = await profilesByBylineName(patches.map((patch) => patch.author));
  return patches.map((patch) => {
    const profile = profiles.get(patch.author.trim().toLowerCase());
    if (!profile) return patch;
    // Their rank is not public, whether it comes from the site or from Discord.
    const hidden = profile.staffHidden && isStaff(normalizeRoleKey(profile.role ?? "member"));
    return {
      ...patch,
      author: preferWebsiteProfile ? (profile.displayName || profile.username) : patch.author,
      authorAvatar: preferWebsiteProfile
        ? (profile.avatarUrl ?? patch.authorAvatar)
        : (patch.authorAvatar ?? profile.avatarUrl ?? undefined),
      authorRole: hidden
        ? "Official Team"
        : preferWebsiteProfile
          ? (profileRoleLabel(profile.role) ?? patch.authorRole)
          : patch.authorRole,
    };
  });
}

export async function getPatchUpdates(customChannelId?: string): Promise<PatchUpdate[]> {
  const token = getDiscordBotToken();

  // A caller-supplied channel is honoured only when it is a real Discord
  // snowflake AND one of the configured patch/announcement channels. This keeps
  // getPatchUpdates from becoming a read-any-channel oracle (order tickets,
  // staff channels) if a future caller forwards unvalidated input — the guard
  // lives here, next to the bot-token fetch it protects, rather than relying on
  // every call site to validate first.
  const patchChannelId = process.env.DISCORD_PATCH_CHANNEL_ID?.trim();
  const announcementsChannelId = process.env.DISCORD_ANNOUNCEMENTS_CHANNEL_ID?.trim();
  const allowedChannels = [patchChannelId, announcementsChannelId].filter(
    (value): value is string => Boolean(value),
  );
  const requestedChannel =
    customChannelId && /^\d{17,20}$/.test(customChannelId) && allowedChannels.includes(customChannelId)
      ? customChannelId
      : undefined;

  const channelId = requestedChannel || patchChannelId || announcementsChannelId || "";

  if (token && channelId) {
    try {
      const guildId = getDiscordGuildId();
      // 300s matches the other upstream feeds (server status, Discord stats).
      // Without it this Discord round trip ran on every /play render.
      const [messages, guildRoles] = await Promise.all([
        fetchChannelMessages(token, channelId, undefined, 30, 300),
        guildId ? fetchGuildRoles(token, guildId, 300) : Promise.resolve(null),
      ]);
      if (messages && Array.isArray(messages) && messages.length > 0) {
        const livePatches: PatchUpdate[] = [];

        for (const msg of messages) {
          const rawContent = msg.content || "";
          const lines = rawContent
            .split("\n")
            .map(cleanDiscordPatchLine)
            .filter(Boolean);
          if (lines.length === 0) continue;

          const lowerRaw = rawContent.toLowerCase();
          const isExplicitPatch =
            lowerRaw.includes("patch") ||
            lowerRaw.includes("changelog") ||
            (lowerRaw.includes("update") &&
              !lowerRaw.includes("birthday") &&
              !lowerRaw.includes("happy birthday") &&
              !lowerRaw.includes("event"));

          // Skip general announcements (e.g. birthday wishes) unless explicitly querying a dedicated channel or post contains patch keywords
          if (!isExplicitPatch && !requestedChannel) {
            continue;
          }

          // Find version line (e.g. "⭐ Patch Update 1.15" or "Patch Update 1.15")
          const versionLine =
            lines.find((l) => {
              const low = l.toLowerCase();
              return low.includes("patch") || low.includes("changelog") || (low.includes("update") && !low.includes("birthday"));
            }) || (isExplicitPatch ? lines[0] : null);

          if (!versionLine) continue;

          const cleanVersion = versionLine.replace(/^[*_#~>⭐\s]+/, "").trim();
          if (cleanVersion.toLowerCase().includes("birthday") || cleanVersion.toLowerCase().includes("happy birthday")) {
            continue;
          }

          // Find target mode (e.g. "Survival - 1.21.11")
          const modeLine =
            lines.find((l) => l.toLowerCase().includes("survival") || l.includes("1.21")) || "Survival - 1.21.11";

          // Extract changes / bullet points
          const changeLines = lines
            .filter((l) => l !== versionLine && l !== modeLine && !l.includes("@everyone") && !l.includes("@here"))
            .map((l) => l.replace(/^[-*•]\s*/, ""));

          const author = msg.member?.nick || msg.author.global_name || msg.author.username || "Mazora Team";

          livePatches.push({
            id: msg.id,
            version: cleanVersion || `Patch Update ${msg.id.slice(-4)}`,
            targetMode: modeLine,
            date: msg.timestamp,
            author,
            authorRole: discordRoleLabel(msg, guildRoles ?? []),
            authorAvatar: discordAvatarUrl(msg, guildId),
            changes: changeLines.length > 0 ? changeLines : [rawContent.slice(0, 150)],
            discordChannel: "#PATCH-UPDATE",
          });
        }

        if (livePatches.length > 0) {
          return enrichPatchAuthors(livePatches);
        }
      }
    } catch (err) {
      console.error(`Failed to query live Discord patch updates for channel ${channelId}:`, err);
    }
  }

  // Check database if Discord sync is stored
  const db = getDb();
  if (db) {
    try {
      /*
        The status filter is not optional. getPatchUpdates() feeds the public
        /play page, and without it every Patch Notes row was eligible —
        including drafts, items still pending review, and the "rejected"
        tombstones the Discord importer keeps for de-duplication. Any of those
        would have been published to visitors the moment Discord was
        unreachable and this fallback ran.

        Ordering by published_at alone also put the never-published rows first:
        Postgres sorts NULLs first in DESC, so rows with no published_at
        outranked every dated one. coalesce matches how loadNews orders, and the
        limit keeps a growing archive from being read in full on every render.

        A scheduled note stays hidden until its time, as in loadNews, and a
        stored byline snapshot naming the internal rank is dropped like there.
      */
      const rows = await db
        .select()
        .from(schema.newsArticles)
        .where(and(
          eq(schema.newsArticles.category, "Patch Notes"),
          eq(schema.newsArticles.status, "published"),
          or(isNull(schema.newsArticles.publishedAt), lte(schema.newsArticles.publishedAt, new Date())),
        ))
        .orderBy(sql`coalesce(${schema.newsArticles.publishedAt}, ${schema.newsArticles.createdAt}) desc`)
        .limit(20);

      if (rows.length > 0) {
        const storedPatches = rows.map((r) => {
          const lines = (r.content ?? "")
            .split("\n")
            .map(cleanDiscordPatchLine)
            .filter(Boolean);
          const targetMode = lines.find((l) => l.includes("Survival") || l.includes("Mode")) || "Survival - 1.21.11";
          const changes = lines.filter((l) => l.startsWith("-") || l.startsWith("*")).map((l) => l.replace(/^[-*]\s*/, ""));

          return {
            id: r.id,
            version: r.title,
            targetMode,
            date: (r.publishedAt ?? r.createdAt).toISOString(),
            author: r.authorName || r.discordAuthor || "Mazora Team",
            authorRole: publicRoleLabel(r.authorRole) ?? publicRoleLabel(r.discordAuthorRole) ?? "Owner",
            authorAvatar: r.authorAvatarUrl || r.discordAuthorAvatarUrl || undefined,
            changes: changes.length > 0 ? changes : [r.excerpt || r.title],
            discordChannel: "#PATCH-UPDATE",
          };
        });
        return enrichPatchAuthors(storedPatches, true);
      }
    } catch {
      // Nothing to show; see below.
    }
  }

  // Neither Discord nor the news table has a note. An empty list lets the page
  // say so. Invented sample notes used to be returned here, and the public
  // /play page showed them to visitors as if they were releases.
  return [];
}
