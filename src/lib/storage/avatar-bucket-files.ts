/**
 * Which files in a user's profile-avatars folder may be deleted.
 *
 * One bucket holds two features' files side by side in each user's folder:
 * profile photos as `avatar-<ts>-<random>.webp`, and self-uploaded Minecraft
 * skins as `skin-raw-<ts>.png` and `skin-head-<ts>.png`.
 *
 * Each upload used to sweep away every other file of its kind. Two uploads at
 * once then deleted each other's: the slower one removed the file the profile
 * had just been pointed at. And the avatar sweep once took uploaded skins too.
 * A row that names a missing object gets a 400 and a JSON body from Supabase,
 * which the browser CORB-blocks, so the picture is simply gone.
 *
 * So a file goes only when nothing points at it AND either the caller knows it
 * was just replaced, or it has been lying there for a day (an upload that never
 * finished). A file uploaded a moment ago by another request is neither.
 *
 * Kept free of `server-only` so the rule can be tested directly; the storage
 * calls that use it live in profile-files.ts.
 *
 * Any name that matches neither feature is never selected. Deleting what you do
 * not recognise is how an unrelated file disappears.
 */

const OWN_FILE = /^(?:avatar|skin-raw|skin-head)-(\d{13})?.+/;
const ABANDONED_MS = 24 * 60 * 60_000;

/** The file name of a URL in this user's own folder, or null for anything else. */
export function ownFileName(url: string | null | undefined, userId: string): string | null {
  const folder = `/profile-avatars/${userId}/`;
  const at = url?.indexOf(folder) ?? -1;
  if (!url || at < 0) return null;
  const name = url.slice(at + folder.length).split("?")[0] ?? "";
  return OWN_FILE.test(name) && !name.includes("/") ? name : null;
}

export function filesToRemove(input: {
  /** Everything in the folder. */
  names: string[];
  /** Just replaced by the caller. */
  replaced: string[];
  /** In use by the profile or the Minecraft link right now. */
  referenced: string[];
  now: number;
}): string[] {
  const inUse = new Set(input.referenced);
  // A body is drawn from the raw skin beside a head, found by its name alone.
  for (const name of input.referenced) inUse.add(name.replace(/^skin-head-/, "skin-raw-"));
  const abandoned = input.names.filter((name) => {
    const uploadedAt = Number(OWN_FILE.exec(name)?.[1]);
    return Number.isFinite(uploadedAt) && input.now - uploadedAt > ABANDONED_MS;
  });
  return [...new Set([...input.replaced, ...abandoned])].filter((name) => OWN_FILE.test(name) && !inUse.has(name));
}
