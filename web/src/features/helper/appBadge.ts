import { useEffect } from "react";

/** The parts of `navigator` the badge needs (missing in browsers without the Badging API). */
export interface BadgeNav {
  setAppBadge?: (n?: number) => Promise<void>;
  clearAppBadge?: () => Promise<void>;
}

/**
 * Puts `n` on the installed app's icon (Dock, home screen), or clears it at 0. Does nothing where the browser has no
 * badge (a plain tab, Firefox) and ignores a refusal (an iPhone home-screen app without notification permission
 * rejects or ignores it). Returns what it tried, for tests.
 */
export function showAppBadge(n: number, nav: BadgeNav = navigator as BadgeNav): "set" | "cleared" | "unsupported" {
  const count = Math.max(0, Math.floor(n));
  try {
    if (count > 0 && nav.setAppBadge) {
      void nav.setAppBadge(count).catch(() => {});
      return "set";
    }
    if (count === 0 && (nav.clearAppBadge || nav.setAppBadge)) {
      void (nav.clearAppBadge ? nav.clearAppBadge() : nav.setAppBadge!(0)).catch(() => {});
      return "cleared";
    }
  } catch {
    // Some browsers throw instead of rejecting (no installed app): the icon just has no number.
  }
  return "unsupported";
}

/** Keeps the app icon's badge on the top bar's "N need you" number; `null` while the Inbox hasn't loaded yet. */
export function useAppBadge(count: number | null) {
  useEffect(() => {
    if (count !== null) showAppBadge(count);
  }, [count]);
}
