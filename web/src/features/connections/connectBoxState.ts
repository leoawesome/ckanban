import type { McpServer } from "../../lib/api/types/connections";
import { canLogin } from "./claudeSignIn";

/** What the connect box (ConnectBox.tsx) shows. */
export type ConnectBoxState =
  | "connected" // answered: connected, Claude carries on
  | "skipped" // answered: the user skipped it
  | "carried" // closed: the user wrote in the chat while it waited, so Claude wasn't told
  | "old" // unanswered, a newer connect box replaced it
  | "loading" // Claude's tools aren't listed yet
  | "missing" // the tool isn't in Connections (any more)
  | "cant" // it can't be fixed by signing in (a program on this Mac, or waiting for an approval)
  | "ready" // connected already, but this box hasn't told Claude yet: Carry on
  | "signing" // a sign-in is under way
  | "failed" // the last sign-in didn't finish
  | "asking";

/**
 * The box's state from its answer, the live tool list and what this box started. `signing`: the user clicked Connect
 * in this box (and hasn't cancelled). Only that sign-in tells Claude by itself once the tool is connected: a box seen
 * later (a done ticket's old chat) never starts a run on its own.
 */
export function connectBoxState(o: {
  answered?: { state: "connected" | "skipped" | "carried" } | null;
  old?: boolean;
  servers: McpServer[] | null;
  service: string;
  signing: boolean;
}): ConnectBoxState {
  if (o.answered) return o.answered.state;
  if (o.old) return "old";
  if (!o.servers) return "loading";
  const s = o.servers.find((x) => x.name === o.service);
  if (!s) return "missing";
  if (s.status === "connected") return "ready";
  if (s.login?.state === "waiting" || o.signing) return "signing";
  if (!canLogin(s) || s.status === "pending") return "cant";
  if (s.login?.state === "failed") return "failed";
  return "asking";
}

/**
 * How often the box re-checks a claude.ai connector while the user connects it there (timed from the start of the
 * last check, which takes about 4 s on the server), and for how long.
 */
export const CONNECTOR_POLL_MS = 3_500;
export const CONNECTOR_POLL_FOR_MS = 15 * 60_000;
/** The least wait between the end of one check and the start of the next. */
export const CONNECTOR_POLL_GAP_MS = 500;

/** Wait before the next check: one period from the start of the last check, but never less than the gap. */
export function nextCheckIn(startedAt: number, now: number, period = CONNECTOR_POLL_MS, gap = CONNECTOR_POLL_GAP_MS): number {
  return Math.max(gap, startedAt + period - now);
}

type Timers = {
  now: () => number;
  set: (f: () => void, ms: number) => unknown;
  clear: (t: unknown) => void;
};
const realTimers: Timers = { now: () => Date.now(), set: (f, ms) => setTimeout(f, ms), clear: (t) => clearTimeout(t as any) };

/**
 * The re-check loop of a waiting Connect box: `check` runs every period (one at a time), `now()` runs one at once
 * (the user came back to the board's tab, likely from claude.ai; during a check it runs one more right after), and
 * after `forMs` it stops and calls `giveUp`. `stop()` ends it for good.
 */
export function recheckLoop(o: { check: () => Promise<unknown>; giveUp: () => void; forMs?: number; period?: number; timers?: Timers }) {
  const t = o.timers ?? realTimers;
  const period = o.period ?? CONNECTOR_POLL_MS;
  const until = t.now() + (o.forMs ?? CONNECTOR_POLL_FOR_MS);
  let stopped = false;
  let running = false;
  let again = false;
  let timer: unknown = null;
  let started = 0;
  const run = async () => {
    timer = null;
    if (stopped) return;
    if (t.now() > until) {
      stopped = true;
      o.giveUp();
      return;
    }
    running = true;
    started = t.now();
    try {
      await o.check();
    } catch {}
    running = false;
    if (stopped) return;
    if (again) {
      again = false;
      void run();
      return;
    }
    timer = t.set(run, nextCheckIn(started, t.now(), period));
  };
  timer = t.set(run, period);
  return {
    now() {
      if (stopped) return;
      if (running) {
        // Focus and "visible" come together on a return: a check that only just started already counts.
        if (t.now() - started > 1_000) again = true;
        return;
      }
      if (timer !== null) t.clear(timer);
      void run();
    },
    stop() {
      stopped = true;
      if (timer !== null) t.clear(timer);
      timer = null;
    },
  };
}

/**
 * Claude's reason as its own sentence before the box's fixed words: a capital first letter and a full stop when it
 * doesn't end with one ("to read your newest email" → "To read your newest email.").
 */
export function reasonSentence(reason: string): string {
  const r = reason.trim();
  if (!r) return "";
  const s = r.charAt(0).toUpperCase() + r.slice(1);
  return /[.!?…][)"'”’]*$/.test(s) ? s : `${s}.`;
}
