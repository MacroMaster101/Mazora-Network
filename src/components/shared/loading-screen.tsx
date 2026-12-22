import { site } from "@/lib/site";

function Crystal({ className }: { className: string }) {
  return (
    <svg viewBox="0 0 30 60" className={`splash-crystal ${className}`}>
      <path d="M15 0 27 16 15 60Z" className="splash-face-right" />
      <path d="M15 0 3 16 15 60Z" className="splash-face-left" />
      <path d="M15 0 27 16 15 23 3 16Z" className="splash-face-top" />
    </svg>
  );
}

/**
 * The opening screen's artwork and words. All of it is timed in CSS (loading.css),
 * so it clears itself even if the page's JavaScript never arrives.
 *
 * The overlay is aria-hidden and its title is deliberately not a heading, so
 * neither a screen reader nor a crawler meets it before the page.
 */
export function LoadingScreen() {
  return (
    <>
      {/* A CSS background, not an <Image>: a preload here would compete with the hero's. */}
      <div className="splash-art" />
      <div className="splash-grid" />
      <div className="splash-glow" />
      <Crystal className="splash-crystal-a" />
      <Crystal className="splash-crystal-b" />
      <Crystal className="splash-crystal-c" />
      <Crystal className="splash-crystal-d" />

      <div className="splash-topline">
        <span>Mazora / Gateway</span>
        <span className="splash-status"><i /> Connecting</span>
      </div>

      <div className="splash-content">
        <div className="splash-mark">
          <i className="splash-orbit splash-orbit-outer" />
          <i className="splash-orbit splash-orbit-inner" />
          {/* Lazy, so it is only fetched when the screen shows; low priority, so it
              does not compete with the hero. */}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/images/mazora-logo-640.webp" alt="" width={640} height={427} loading="lazy" fetchPriority="low" />
        </div>
        <p className="splash-eyebrow"><i /> Enter the network <i /></p>
        <p className="splash-title">Preparing your adventure</p>
        <p className="splash-copy">Syncing worlds, players, and the latest from Mazora.</p>
        <div className="splash-progress">
          <div className="splash-line"><i /></div>
          <div className="splash-meta">
            <span>Loading world</span>
            <span className="splash-dots"><i /><i /><i /></span>
          </div>
        </div>
      </div>

      <div className="splash-foot">
        <span>Java + Bedrock</span>
        <i />
        <span>{site.javaIp}</span>
      </div>
    </>
  );
}
