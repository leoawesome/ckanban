import { useEffect, useState } from "react";
import { api, type RecapAnswer } from "../../lib/api";
import { browserStore } from "../../lib/drafts";
import { RECAP_ROWS, SEEN_EVERY_MS, checkRecap, markSeen } from "./recap";

export interface RecapShown {
  answer: RecapAnswer;
  awayMs: number;
}

/**
 * The "Since you left" window: on opening the page, on showing it again, and once a minute while it is on screen (a
 * Mac that slept with the page open fires no visibility change), it runs `checkRecap`; after more than an hour away it
 * loads what changed on every board since then and shows the window when anything did. Hiding the page saves the time,
 * except while a recap is still owed (its request is out or failed), so a failed one is asked for again on return.
 */
export function useRecap() {
  const [shown, setShown] = useState<RecapShown | null>(null);
  useEffect(() => {
    const store = browserStore();
    const visible = () => document.visibilityState === "visible";
    let asking = false;
    let owed = false;
    let gone = false;
    const check = () => {
      if (asking) return;
      asking = true;
      owed = true;
      checkRecap(store, Date.now(), (since) => api.recapSince(since, RECAP_ROWS))
        .then((r) => { owed = false; if (r && !gone) setShown(r); })
        .catch(() => {})
        .finally(() => { asking = false; });
    };
    const onHide = () => { if (!owed) markSeen(store); };
    const onVisibility = () => (visible() ? check() : onHide());
    if (visible()) check();
    const timer = setInterval(() => { if (visible()) check(); }, SEEN_EVERY_MS);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", onHide);
    return () => {
      gone = true;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", onHide);
    };
  }, []);
  return { recap: shown, closeRecap: () => setShown(null) };
}
