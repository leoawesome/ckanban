import { useCallback, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { api, type RecapAnswer } from "../../lib/api";
import { browserStore } from "../../lib/drafts";
import { messagesRoute } from "../helper/helperText";
import { ALERT_OPENS } from "../helper/push";
import { RECAP_ROWS, SEEN_EVERY_MS, checkRecap, isNews, markLeft, markSeen } from "./recap";

export interface RecapShown {
  answer: RecapAnswer;
  /** When this device was last seen (ms): the list is what changed since then. */
  since: number;
  awayMs: number;
}

/** An alert's page that didn't open (the user kept an unsaved form) holds the window no longer than this. */
const OPENING_MS = 3000;

const load = (since: string) => api.recapSince(since, RECAP_ROWS);
/** The address is a ticket or a message. */
const isPage = (hash: string) => !!messagesRoute(hash) || /^#\/[^/?]+\/[^?]/.test(hash);

/**
 * The "Since you left" window: on opening the page, on showing it again, and once a minute while it is on screen (a
 * Mac that slept with the page open fires no visibility change), it runs `checkRecap`; after more than an hour away it
 * loads what changed on every board since then and shows the window when a ticket needs the user or finished.
 *
 * A ticket or message opened by a tapped alert comes first (`pageOpen`: one is on screen): the window waits, or closes
 * when it was up already, and comes with a list loaded then once the user is back on the board. The seen time stays as
 * it was meanwhile, so it also comes when the app was closed in between.
 */
export function useRecap(pageOpen: boolean) {
  const [shown, setShown] = useState<RecapShown | null>(null);
  const now = useRef(shown);
  now.current = shown;
  const page = useRef(pageOpen);
  page.current = pageOpen;
  // A tapped alert's page came, and since then the window was neither shown nor found needless. Read before App.tsx
  // takes ?from=notif out of the address.
  const alert = useRef<boolean | null>(null);
  alert.current ??= new URLSearchParams(location.search).get("from") === "notif" && isPage(location.hash);
  /** The alert is tapped, its page isn't on screen yet. */
  const opening = useRef(false);
  const checkNow = useRef(() => {});

  useEffect(() => {
    const store = browserStore();
    const visible = () => document.visibilityState === "visible";
    let asking = false;
    let gone = false;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const held = () => !!alert.current && (page.current || opening.current);
    const check = () => {
      if (asking || !visible()) return;
      asking = true;
      let again = false;
      checkRecap(store, Date.now(), load, held)
        .then((r) => {
          // Back on the board while the list was still loading for nothing: look again at once.
          if (r === "held") return void (again = !held());
          if (gone) return;
          alert.current = held();
          if (r) setShown(r);
        })
        .catch(() => {})
        .finally(() => {
          asking = false;
          if (again && !gone) check();
        });
    };
    checkNow.current = check;
    const onAlert = (e: Event) => {
      const hash = (e as CustomEvent<string>).detail;
      if (typeof hash !== "string" || !isPage(hash)) return;
      alert.current = true;
      opening.current = !page.current;
      clearTimeout(timeout);
      if (opening.current) timeout = setTimeout(() => { opening.current = false; check(); }, OPENING_MS);
      const up = now.current;
      if (!up) return;
      markSeen(store, up.since);
      // At once: push.ts then waits for the window's Back step to go.
      flushSync(() => setShown(null));
    };
    const onVisibility = () => (visible() ? check() : markLeft(store));
    const onHide = () => markLeft(store);
    check();
    const timer = setInterval(check, SEEN_EVERY_MS);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", onHide);
    window.addEventListener(ALERT_OPENS, onAlert);
    return () => {
      gone = true;
      clearInterval(timer);
      clearTimeout(timeout);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", onHide);
      window.removeEventListener(ALERT_OPENS, onAlert);
    };
  }, []);

  useEffect(() => {
    if (pageOpen) opening.current = false;
    else if (alert.current && !opening.current) checkNow.current();
  }, [pageOpen]);

  const closeRecap = useCallback(() => setShown(null), []);
  /** Loads the open window's list again, for the same time away; false when only working tickets are left in it. */
  const refreshRecap = useCallback(async () => {
    const since = now.current?.since;
    if (since === undefined) return false;
    const answer = await load(new Date(since).toISOString());
    setShown((s) => (s?.since === since ? { answer, since, awayMs: Date.now() - since } : s));
    return isNews(answer);
  }, []);
  return { recap: shown, closeRecap, refreshRecap };
}
