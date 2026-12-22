import type { CSSProperties } from "react";
import { loadingLabelFor, loadingLayoutFor, loadingSceneFor, type LoadingLayout } from "@/lib/loading-layout";
import { cn } from "@/lib/utils";

/** One shimmering bar. `w` is its width; everything else comes from the class. */
function Bar({ className, w }: { className?: string; w?: string }) {
  return <span className={cn("sk-bar", className)} style={w ? ({ width: w } as CSSProperties) : undefined} />;
}

const times = (count: number) => Array.from({ length: count }, (_, index) => index);

function Card() {
  return (
    <div className="sk-card">
      <Bar className="sk-icon" />
      <Bar className="sk-heading" w="62%" />
      <Bar w="100%" />
      <Bar w="78%" />
    </div>
  );
}

function Rows({ count = 5 }: { count?: number }) {
  return (
    <div className="sk-card sk-rows">
      {times(count).map((row) => (
        <div key={row} className="sk-row">
          <Bar className="sk-avatar" />
          <div>
            <Bar w={row % 2 ? "34%" : "46%"} />
            <Bar className="sk-small" w={row % 2 ? "58%" : "40%"} />
          </div>
          <Bar className="sk-pill" />
        </div>
      ))}
    </div>
  );
}

function Lines({ blocks = 3 }: { blocks?: number }) {
  return (
    <div className="sk-card sk-lines">
      {times(blocks).map((block) => (
        <div key={block}>
          <Bar className="sk-heading" w="44%" />
          <Bar w="100%" />
          <Bar w="94%" />
          <Bar w="68%" />
        </div>
      ))}
    </div>
  );
}

/** Left-aligned title and lead, as PageHero draws them. */
function Hero() {
  return (
    <div className="sk-hero">
      <Bar className="sk-small" w="8rem" />
      <Bar className="sk-title" w="min(30rem, 88%)" />
      <Bar w="min(34rem, 96%)" />
      <Bar w="min(22rem, 66%)" />
    </div>
  );
}

/** Centred logo, title and buttons, as home, the store, news and voting have. */
function Stage() {
  return (
    <div className="sk-stage">
      <div className="sk-stage-top">
        <Bar className="sk-stat" />
        <Bar className="sk-logo" />
        <Bar className="sk-stat" />
      </div>
      <Bar className="sk-title" w="min(34rem, 86%)" />
      <Bar className="sk-title" w="min(24rem, 62%)" />
      <Bar w="min(30rem, 80%)" />
      <div className="sk-actions">
        <Bar className="sk-button" />
        <Bar className="sk-button" />
      </div>
    </div>
  );
}

function Body({ layout }: { layout: LoadingLayout }) {
  switch (layout) {
    case "stage":
      return <Stage />;
    case "rows":
      return (
        <>
          <Hero />
          <Rows />
        </>
      );
    case "columns":
      return (
        <>
          <Hero />
          <div className="sk-columns">
            <Lines blocks={2} />
            <Lines blocks={2} />
          </div>
        </>
      );
    case "legal":
      return (
        <>
          <Hero />
          <div className="sk-legal">
            <div className="sk-card sk-contents">
              {times(8).map((row) => (
                <Bar key={row} w={row % 3 ? "82%" : "60%"} />
              ))}
            </div>
            <Lines />
          </div>
        </>
      );
    case "article":
      return (
        <>
          <Hero />
          <div className="sk-article">
            <Bar className="sk-media" />
            <Lines blocks={2} />
          </div>
        </>
      );
    default:
      return (
        <>
          <Hero />
          <div className="sk-grid">
            {times(6).map((card) => (
              <Card key={card} />
            ))}
          </div>
        </>
      );
  }
}

/** The main column of a dashboard or staff page; the sidebar and header stay put. */
export function AccountContentSkeleton() {
  return (
    <div className="page-skeleton-account" role="status" aria-busy="true">
      <span className="sr-only">Loading page…</span>
      <div className="sk-account" aria-hidden="true">
        <Bar className="sk-small" w="7rem" />
        <Bar className="sk-title" w="min(22rem, 80%)" />
        <Bar w="min(30rem, 92%)" />
        <div className="sk-stats">
          {times(4).map((card) => (
            <div key={card} className="sk-card">
              <Bar className="sk-small" w="56%" />
              <Bar className="sk-heading" w="38%" />
            </div>
          ))}
        </div>
        <Rows />
      </div>
    </div>
  );
}

/**
 * Stands in for a public page during a slow navigation. It sits below the site
 * header, which stays visible and usable.
 */
export function PageSkeleton({ path }: { path: string }) {
  const layout = loadingLayoutFor(path);

  return (
    <div className="page-skeleton" data-layout={layout} data-scene={loadingSceneFor(path)} role="status" aria-busy="true">
      <span className="sr-only">{loadingLabelFor(path)}…</span>
      <div className="page-skeleton-inner shell" aria-hidden="true">
        {layout === "account" ? (
          <div className="sk-account-frame">
            <div className="sk-card sk-contents">
              <Bar className="sk-avatar" />
              {times(8).map((row) => (
                <Bar key={row} w={row % 3 ? "82%" : "60%"} />
              ))}
            </div>
            <div className="sk-account">
              <Bar className="sk-title" w="min(22rem, 80%)" />
              <Bar w="min(30rem, 92%)" />
              <Rows />
            </div>
          </div>
        ) : (
          <Body layout={layout} />
        )}
      </div>
    </div>
  );
}
