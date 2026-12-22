"use client";

import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import { OPENING_ATTRIBUTE } from "@/lib/opening-screen";
import { LoadingScreen } from "./loading-screen";

/** loading.css has the screen gone, and the hero settled, by 2250ms. */
export const UNMOUNT_AFTER_MS = 2300;

/** The home page's opening screen. See opening-screen.ts for when it shows. */
export function InitialSiteLoader() {
  // From the first render only: moving to home from another page is not an opening.
  const pathname = usePathname();
  const [mounted, setMounted] = useState(pathname === "/");

  useEffect(() => {
    if (!mounted) return;
    const timer = window.setTimeout(() => {
      setMounted(false);
      document.documentElement.removeAttribute(OPENING_ATTRIBUTE);
    }, UNMOUNT_AFTER_MS);
    return () => window.clearTimeout(timer);
  }, [mounted]);

  if (!mounted) return null;

  return (
    <div className="splash" aria-hidden="true">
      <LoadingScreen />
    </div>
  );
}
