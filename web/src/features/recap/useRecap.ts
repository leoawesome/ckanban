import { useCallback, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { api, onReconnect, type RecapAnswer } from "../../lib/api";
import { browserStore } from "../../lib/drafts";
import { hasWords } from "../../lib/typedWords";
import { messagesRoute } from "../helper/helperText";
import { ALERT_OPENS } from "../helper/push";
import { LOOK_MS, RECAP_ROWS, RETRIES, RETRY_MS, SEEN_EVERY_MS, TYPED_MS, checkRecap, hasNews, isNews, markLeft, markSeen } from "./recap";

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
const isPage = (hash: string) => !!messagesRoute(hash) || /^#\/[^~/?][^/?]*\/[^?]/.test(hash);

/**
 * The "Since you left" window: on opening the page, on showing it again, and once a minute while it is on screen (a
 * Mac that slept with the page open fires no visibility change), it runs `checkRecap`; after more than an hour away it
 * loads what changed on every board since then and shows the window when a ticket needs the user or finished.
 *
 * A ticket or message opened by a tapped alert comes first (`pageOpen`: one is on screen): the window waits, or closes
 * when it was up already, and comes with a list loaded then once the user is back on the board. The seen time stays as
 * it was meanwhile, so it also comes when the app was closed in between. The same goes for a ticket left open (`ticket`)
 * that has news in the list itself, and for any open ticket or message while the user types. Once held it stays held
 * until the board: an answered ticket leaves the list, and the window would jump over the chat.
 *
 * Typing on the board only delays the window until the user stops. A request that got no answer is tried again soon.
 */
export function useRecap(pageOpen: boolean, ticket: { board: string; id: string } | null, on = true) {
  const [shown, setShown] = useState<RecapShown | null>(null);
  const now = useRef(shown);
  now.current = shown;
  const page = useRef(pageOpen);
  page.current = pageOpen;
  const open = useRef(ticket);
  open.current = ticket;
  // A tapped alert's page came (or an open page holds the window for another reason above), and since then the window
  // was neither shown nor found needless. Read before App.tsx takes ?from=notif out of the address.
  const alert = useRef<boolean | null>(null);
  alert.current ??= new URLSearchParams(location.search).get("from") === "notif" && isPage(location.hash);
  /** The alert is tapped, its page isn't on screen yet. */
  const opening = useRef(false);
  const checkNow = useRef(() => {});

  useEffect(() => {
    // The ticket beside the chat (app/ticketFrame.ts): the page around it asks.
    if (!on) return;
    const store = browserStore();
    const visible = () => document.visibilityState === "visible";
    let asking = false;
    let gone = false;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let later: ReturnType<typeof setTimeout> | undefined;
    let failed = 0;
    let keyAt = -Infinity;
    // Escape leaves a page or a field, it types nothing.
    const onKey = (e: KeyboardEvent) => { if (e.key !== "Escape") keyAt = Date.now(); };
    /** The focused field only: search words left on the board would hold the window for ever. */
    const typing = () => Date.now() - keyAt < TYPED_MS || hasWords(document.activeElement);
    const alerted = () => !!alert.current && (page.current || opening.current);
    const held = (answer?: RecapAnswer) => {
      if (alerted()) return true;
      // On the board a list that couldn't be shown isn't asked for; an open ticket needs it to see whose news it is.
      if (!answer) return !page.current && typing();
      return isNews(answer) && (typing() || hasNews(answer, open.current));
    };
    const check = () => {
      if (asking || !visible()) return;
      asking = true;
      clearTimeout(later);
      let again = false;
      checkRecap(store, Date.now(), load, held)
        .then((r) => {
          failed = 0;
          if (gone) return;
          if (r === "held") {
            if (page.current) alert.current = true;
            // Back on the board while the list was still loading for nothing: look again at once.
            else if (!held()) again = true;
            else if (!alerted()) later = setTimeout(check, LOOK_MS);
            return;
          }
          alert.current = alerted();
          if (r) setShown(r);
        })
        .catch(() => { if (!gone && failed++ < RETRIES) later = setTimeout(check, RETRY_MS); })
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
    const afresh = () => { failed = 0; check(); };
    const onVisibility = () => (visible() ? afresh() : markLeft(store));
    const onHide = () => markLeft(store);
    check();
    const timer = setInterval(check, SEEN_EVERY_MS);
    const offReconnect = onReconnect(afresh);
    window.addEventListener("keydown", onKey, true);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", onHide);
    window.addEventListener(ALERT_OPENS, onAlert);
    return () => {
      gone = true;
      clearInterval(timer);
      clearTimeout(timeout);
      clearTimeout(later);
      offReconnect();
      window.removeEventListener("keydown", onKey, true);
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
