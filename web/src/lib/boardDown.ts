// Is the board (the daemon) answering this page? A request that gets no answer at all, or the live connection
// dropping, makes the page ask GET /api/restart (small, cheap) until it answers. A blip that answers within SHOW_MS
// shows nothing. After SHOW_MS the page reports connection loss and after GIVE_UP_MS it suggests checks.
// It keeps asking quietly in both states, and the strip goes
// as soon as an answer comes (the live connection's reconnect then refetches everything).
// Kept free of DOM and React types so bun tests can drive it with a fake clock.

import { therePath } from "./shareMode";

/** "checking": something failed and the page is asking; nothing shows yet, but the error toasts of background loads are held. */
export type DownState = "up" | "checking" | "down" | "gaveUp";

/** Down this long before the strip shows, so a blip (a quick restart) doesn't flash it. */
export const SHOW_MS = 4000;
/** After prolonged silence, show connection checks and Try again. */
export const GIVE_UP_MS = 5 * 60_000;
/** How often the page asks during brief and prolonged outages. */
export const PROBE_MS = 2000;
export const PROBE_SLOW_MS = 10_000;
/** A request that hangs this long counts as no answer. */
export const PROBE_TIMEOUT_MS = 5000;

export type DownTimers = {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(id: unknown): void;
};
export type DownDeps = {
  /** True when the board itself answered (see `fromBoard`), false when nothing did in time. */
  probe: () => Promise<boolean>;
  timers?: DownTimers;
};

const realTimers: DownTimers = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
};

export function createBoardDown(deps: DownDeps) {
  const timers = deps.timers ?? realTimers;
  const subs = new Set<() => void>();
  let state: DownState = "up";
  let since = 0;
  let timer: unknown = null;
  let asking: Promise<boolean> | null = null;

  const set = (s: DownState) => {
    if (s === state) return;
    state = s;
    for (const f of subs) {
      try {
        f();
      } catch {}
    }
  };
  /** The state from how long the board has been silent. */
  const fromSilence = (): DownState => {
    const gone = timers.now() - since;
    return gone >= GIVE_UP_MS ? "gaveUp" : gone >= SHOW_MS ? "down" : "checking";
  };
  const schedule = () => {
    if (timer !== null) timers.clearTimeout(timer);
    // While only checking, ask again right when the strip would show, so a blip never flashes it.
    const wait = state === "gaveUp" ? PROBE_SLOW_MS : state === "checking" ? Math.max(0, since + SHOW_MS - timers.now()) : PROBE_MS;
    timer = timers.setTimeout(() => {
      timer = null;
      void ask();
    }, wait);
  };

  /** Ask the board once; at most one question in flight. */
  function ask(): Promise<boolean> {
    if (asking) return asking;
    asking = deps.probe().catch(() => false).then((ok) => {
      asking = null;
      if (state === "up") return true; // answered meanwhile (a request came back): nothing to do
      if (ok) {
        if (timer !== null) timers.clearTimeout(timer);
        timer = null;
        set("up");
        return true;
      }
      set(fromSilence());
      schedule();
      return false;
    });
    return asking;
  }

  return {
    state: () => state,
    /** Something got no answer: start asking (does nothing while already asking). */
    suspect() {
      if (state !== "up") return;
      since = timers.now();
      set("checking");
      void ask();
    },
    /** A request got an answer: the board is up. */
    answered() {
      if (state === "up") return;
      if (timer !== null) timers.clearTimeout(timer);
      timer = null;
      set("up");
    },
    /** Try again: ask at once. Resolves true when the board answered. */
    retry(): Promise<boolean> {
      return state === "up" ? Promise.resolve(true) : ask();
    },
    subscribe(fn: () => void): () => void {
      subs.add(fn);
      return () => {
        subs.delete(fn);
      };
    },
  };
}

/** Network errors from fetch (Chrome "Failed to fetch", Safari "Load failed", Firefox "NetworkError…"). */
export const isNoAnswer = (e: unknown) => e instanceof TypeError;

/** What a request says when the board gave no answer. */
export const NO_ANSWER = "The board isn't answering.";

/**
 * Whether an answer is the board's own. With its computer off, the tunnel in front of it answers for it: a page with 530
 * or another number from 500 up. The board's own errors are JSON. `json`: whether the body could be read as JSON.
 */
export const fromBoard = (status: number, json: boolean) => status < 500 || json;

async function probeBoard(): Promise<boolean> {
  const ac = typeof AbortController !== "undefined" ? new AbortController() : null;
  const t = setTimeout(() => ac?.abort(), PROBE_TIMEOUT_MS);
  try {
    const r = await fetch(therePath(), { cache: "no-store", signal: ac?.signal });
    return fromBoard(r.status, r.status < 500 || await r.json().then(() => true, () => false));
  } catch {
    return false;
  } finally {
    clearTimeout(t);
  }
}

/** This page's one monitor (request.ts feeds it; the strip and the toasts read it). */
export const boardDown = createBoardDown({ probe: probeBoard });
