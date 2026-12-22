"use client";

import Image from "next/image";
import { usePathname } from "next/navigation";
import { loadingLabelFor } from "@/lib/loading-layout";

/**
 * The round logo loader, for full-screen pages without a site header (two-step
 * codes, password reset, suspended accounts). Every other page gets a skeleton in
 * its own shape: see page-skeleton.tsx.
 *
 * The 250ms appearance delay lives in CSS, so quick navigations never
 * flash it and the loading layer never depends on hydration to look right.
 *
 * `tone="world"` uses theme-matched artwork for the public site, dashboard and
 * admin. `tone="surface"` sits within the auth form column's theme surface.
 *
 * `forPath` overrides the label's source. A `loading.tsx` fallback renders
 * *after* the router has committed the new URL, so `usePathname()` is already
 * the destination and the default is right. NavigationLoader renders this
 * during the transition instead, while `usePathname()` still reports the page
 * being left — it passes the destination explicitly so the label does not read
 * "Loading store" on the way *out* of the store.
 */
export function RouteLoading({
  tone = "world",
  forPath,
  instant = false,
}: {
  tone?: "world" | "surface";
  forPath?: string;
  instant?: boolean;
}) {
  const pathname = usePathname();
  const target = forPath ?? pathname;

  return (
    // Next's scroll manager inspects the first element in a loading boundary.
    // Keeping this wrapper in normal flow lets it focus/scroll normally while
    // the inner world-tone screen remains a fixed full-viewport overlay.
    <div className="route-loading-boundary">
      <div
        className="route-loading"
        data-tone={tone}
        /*
          As a loading.tsx fallback this mounts the instant a navigation starts, so
          the 250ms CSS appearance delay is what stops quick hops from flashing it.
          NavigationLoader instead waits out its own slow-navigation threshold
          before mounting, so by the time this renders the delay has already been
          served — paying it twice would push the logo past a second.
        */
        data-instant={instant ? "true" : undefined}
        role="status"
        aria-live="polite"
      >
        <span className="sr-only">Loading page…</span>
        <div className="route-loading-ring" aria-hidden="true">
          <Image
            src="/images/mazora-logo.webp"
            alt=""
            width={216}
            height={144}
            className="route-loading-logo"
          />
        </div>
        <p className="route-loading-title" aria-hidden="true">{loadingLabelFor(target)}</p>
        <p className="route-loading-copy" aria-hidden="true">One moment…</p>
      </div>
    </div>
  );
}
