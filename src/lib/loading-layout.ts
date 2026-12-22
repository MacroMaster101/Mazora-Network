/**
 * Which loading placeholder stands in for a page while it is on its way.
 *
 * Each shape follows the layout of the pages it covers, so little moves when the
 * real page arrives. `ring` is the round logo loader, for the full-screen pages
 * that have no site header to keep in view.
 */
export type LoadingLayout =
  | "stage"
  | "cards"
  | "rows"
  | "columns"
  | "legal"
  | "article"
  | "account"
  | "ring";

/** The artwork behind the page, so the placeholder does not change the scene. */
export type LoadingScene = "valley" | "store" | "news" | "vote";

const RING = new Set([
  "two-factor",
  "account-suspended",
  "reset-password",
  "verify-email",
  "confirm-email",
  "login",
  "register",
  "forgot-password",
]);
const LEGAL = new Set(["terms", "privacy", "refunds", "rules"]);
const ROWS = new Set(["leaderboards", "players", "forums", "status"]);
const COLUMNS = new Set(["play", "discord", "cart", "launch-status"]);
/** Listing pages whose children are a single long read or product. */
const ARTICLES = new Set(["news", "events", "store", "game-modes", "players"]);

const segmentsOf = (pathname: string) => pathname.split("/").filter(Boolean);

export function loadingLayoutFor(pathname: string): LoadingLayout {
  const [first, second] = segmentsOf(pathname);
  if (!first) return "stage";
  if (RING.has(first)) return "ring";
  if (first === "dashboard" || first === "admin") return "account";
  if (second && ARTICLES.has(first)) return "article";
  if (first === "store" || first === "news" || first === "vote") return "stage";
  if (LEGAL.has(first)) return "legal";
  if (ROWS.has(first)) return "rows";
  if (COLUMNS.has(first)) return "columns";
  if (first === "support" && second) return second === "suggestions" ? "rows" : "columns";
  return "cards";
}

export function loadingSceneFor(pathname: string): LoadingScene {
  const [first] = segmentsOf(pathname);
  return first === "store" || first === "news" || first === "vote" ? first : "valley";
}

/** "/game-modes" -> "Loading game modes", "/" -> "Loading home". */
export function loadingLabelFor(pathname: string): string {
  const [first] = segmentsOf(pathname);
  return `Loading ${first ? first.replace(/-/g, " ") : "home"}`;
}

/**
 * The dashboard and staff panel have their own loading.tsx, but it only shows
 * once their layout is there. Moving around inside one is therefore Next's job;
 * arriving from anywhere else still needs a placeholder.
 */
export function hasOwnLoader(from: string, to: string): boolean {
  const area = segmentsOf(to)[0];
  return (area === "dashboard" || area === "admin") && segmentsOf(from)[0] === area;
}
