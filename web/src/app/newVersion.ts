import { useEffect, useRef } from "react";
import { onlyBaseLayers } from "../lib/layers";
import { hasWords } from "../lib/typedWords";
import { FRAME_ATTR } from "./ticketFrame";

/**
 * An open page loads a new version by itself. A board built from source always calls its version "dev", so when the live
 * connection comes back the page also compares the script the board serves now with the one it runs. A different one is
 * loaded at the next quiet moment (`notQuiet`): losing typed words is worse than an old page.
 */

const SCRIPT = /<script\b[^>]*\bsrc="\/(assets\/index-[\w-]+\.js)"/;

/** The page's own script in the board's HTML; null for anything else (a sign-in page, an error). */
export const pageScript = (html: string): string | null => SCRIPT.exec(html)?.[1] ?? null;

/** The script this page runs; null when it isn't a built page. */
export const runningScript = (): string | null => pageScript(document.documentElement.outerHTML);

/** The script the board serves now; null when it serves another page (a sign-in page), undefined when it gave no answer. */
async function servedScript(): Promise<string | null | undefined> {
  try {
    const r = await fetch("/", { cache: "no-store" });
    return r.ok ? pageScript(await r.text()) : undefined;
  } catch {
    return undefined;
  }
}

const TRIED = "ckanban.loadedVersions";
/** Notes that the page loads `version` now. False: it did already, or the browser can't keep that (it could loop). */
function firstLoad(version: string): boolean {
  try {
    const tried: string[] = JSON.parse(sessionStorage.getItem(TRIED) ?? "[]");
    if (tried.includes(version)) return false;
    const next = JSON.stringify([...tried, version].slice(-50));
    sessionStorage.setItem(TRIED, next);
    return sessionStorage.getItem(TRIED) === next;
  } catch {
    return false;
  }
}

/** When the board gave no answer to the look after a reconnect: the waits before the next tries. Then it stops. */
export const RETRY_MS = [2000, 5000, 10_000, 20_000, 25_000];
/** How often a waiting page looks for its quiet moment: a window that closed, a message that went out. */
export const LOOK_MS = 2000;
/** Hands off keys, mouse and screen for this long, so a first letter isn't lost either. */
export const STILL_MS = 5000;

let touchedAt = -Infinity;
let held = false;
let listening = false;
function listen() {
  if (listening) return;
  listening = true;
  const on = (types: string[], fn: () => void) => { for (const t of types) window.addEventListener(t, fn, { capture: true, passive: true }); };
  on(["keydown", "input", "wheel", "pointermove", "touchmove"], () => { touchedAt = Date.now(); });
  on(["pointerdown", "touchstart"], () => { touchedAt = Date.now(); held = true; });
  on(["pointerup", "pointercancel", "touchend", "touchcancel"], () => { touchedAt = Date.now(); held = false; });
}

/** Open windows, panels and forms, also those that keep no place in lib/layers.ts. `.qfoot`: a questions form not sent yet.
 *  `data-always`: a message about a tap that was lost; other errors must not hold an old page. */
const OPEN = "[role=dialog], [role=alertdialog], dialog[open], .overlay, .side-panels:not([hidden]), form, .qfoot, .panel-huddle-start, .toast-action, .toast[data-always], .file-viewer, .sortable-card[aria-pressed=true]";
/** The open ticket itself, which the address keeps, and a phone's offer to turn on notifications, which comes again. */
const KEPT = ".drawer-wrap > .panel, .push-prompt";

/** The ticket beside the chat is this same app: what it says of itself (`shareQuiet`). Null: quiet, or not there. */
type Told = Window & { ckNotQuiet?: () => string | null };
const ticketFrame = () => document.querySelector<HTMLIFrameElement>(`iframe[${FRAME_ATTR}]`);
function frameNotQuiet(frame: HTMLIFrameElement | null): string | null {
  // A frame that shows the browser's own error page belongs to no site and can't be asked.
  try { return (frame?.contentWindow as Told | null | undefined)?.ckNotQuiet?.() ?? null; } catch { return null; }
}
/** In that frame: lets the page around it ask. */
export function shareQuiet(busy: () => boolean) {
  listen();
  (window as Told).ckNotQuiet = () => (busy() ? "unsaved work in the ticket" : notQuiet());
}

/** Why the page can't be loaded again now without a loss; null at a quiet moment. */
export function notQuiet(now = Date.now()): string | null {
  if ([...document.querySelectorAll("input, textarea, [contenteditable]")].some(hasWords)) return "words in a field";
  for (const el of document.querySelectorAll(OPEN)) {
    if (!el.matches(KEPT)) return "a window or form is open";
  }
  if (!onlyBaseLayers()) return "a menu is open";
  // Keys and clicks in a page shown inside this one aren't heard here.
  const frame = ticketFrame();
  const inside = frameNotQuiet(frame);
  if (inside) return inside;
  if (document.activeElement?.tagName === "IFRAME" && document.activeElement !== frame) return "a page inside this one is in use";
  if ([...document.querySelectorAll<HTMLMediaElement>("video, audio")].some((m) => !m.paused && !m.ended)) return "a video or sound plays";
  // Held down (a drag); a release the page never heard doesn't count for ever.
  if (now - touchedAt < (held ? 60_000 : STILL_MS)) return "in use";
  return null;
}

let updateAsked = false;
/** The user pressed Update now here (false: it failed): that version is loaded at once, whatever is open. */
export const askedUpdate = (asked: boolean) => { updateAsked = asked; };

/**
 * Returns what to call when the live connection is back, with the board's version name now and the one before.
 * `busy`: what only the page knows, asked at that moment. `reload` also keeps the open page for after the load.
 */
export function useNewVersion({ busy, reload }: { busy: () => boolean; reload: () => void }): (now: string, was: string | undefined) => void {
  const deps = useRef({ busy, reload });
  deps.current = { busy, reload };
  const back = useRef<(now: string, was: string | undefined) => void>(() => {});
  useEffect(() => {
    listen();
    const running = runningScript();
    /** The version name this page came with, and the one the board has now when that is another. */
    let first: string | undefined;
    let named: string | null = null;
    /** What to load; null: nothing new. */
    let due: string | null = null;
    let looking = false;
    let gone = false;
    let timer: ReturnType<typeof setInterval> | undefined;
    let again: ReturnType<typeof setTimeout> | undefined;
    const quiet = () => !deps.current.busy() && !notQuiet();
    const wait = (on: boolean) => {
      clearInterval(timer);
      timer = on && !gone ? setInterval(() => void look(), LOOK_MS) : undefined;
    };
    const read = async () => {
      const served = running ? await servedScript() : null;
      due = !served ? null : served !== running ? served : named;
      return served;
    };
    /** Loads it when it is quiet, asking the board again first: it may be restarting, or have a newer one by now. */
    async function look() {
      if (!due || looking || !quiet()) return;
      looking = true;
      const before = due;
      const answered = await read();
      looking = false;
      if (gone) return;
      // The board is away just now: look again later.
      if (!answered) due = before;
      else if (!due) wait(false);
      else if (quiet()) {
        wait(false);
        const version = due;
        due = null;
        if (firstLoad(version)) deps.current.reload();
      }
    }
    back.current = (now, was) => {
      if (was && was !== now && updateAsked) return deps.current.reload();
      first ??= was;
      named = first && first !== now ? `version ${now}` : null;
      ask(0);
    };
    const ask = (tries: number) => {
      const before = due;
      clearTimeout(again);
      void read().then((served) => {
        if (gone) return;
        if (served === undefined) {
          // What was found earlier still waits: `look` asks the board again before it loads it.
          due ??= before;
          clearTimeout(again);
          if (tries < RETRY_MS.length) again = setTimeout(ask, RETRY_MS[tries], tries + 1);
        }
        wait(!!due);
        void look();
      });
    };
    const seen = () => void look();
    document.addEventListener("visibilitychange", seen);
    return () => {
      gone = true;
      wait(false);
      clearTimeout(again);
      document.removeEventListener("visibilitychange", seen);
    };
  }, []);
  return useRef((now: string, was: string | undefined) => back.current(now, was)).current;
}

const PLACE = "ckanban.pageAfterLoad";
/** Keeps what the address doesn't say (the open page, the board's filters) over the page's own reload. */
export function keepPlace(place: unknown) {
  try { sessionStorage.setItem(PLACE, JSON.stringify(place)); } catch { /* it opens on the board */ }
}
/** The kept place, once. */
export function takePlace<T>(): T | null {
  try {
    const raw = sessionStorage.getItem(PLACE);
    sessionStorage.removeItem(PLACE);
    return raw ? JSON.parse(raw) as T : null;
  } catch {
    return null;
  }
}
