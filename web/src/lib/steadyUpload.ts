// Gets one photo or file up over a line that comes and goes. A try that got no answer waits until the board answers and
// goes again; a try that stopped moving is ended and goes again; the board's own "no" (too big, wrong type) ends it at
// once. There is no limit on the whole upload: 20 MB takes minutes on a weak line.
//
// "Moving" is asked of the board, not only of the browser. A browser counts bytes as sent once they are in the phone's
// own send buffer: 300 KB at 100 kbit/s reads "all sent" after 0.1 s and then nothing for 21 s, just like a dead line.
// The board tells its count over the live connection, since a question would wait behind the photo's own bytes; the
// question is for when that connection is gone.
// Kept free of DOM and React so bun tests can drive it with a fake clock.

import { refused } from "./refused";

/** No byte further for this long: the try is ended and started again. */
export const STILL_MS = 20_000;
/** How often a running try is looked at. */
export const TICK_MS = 2500;
/** This long without the browser reporting progress before the board is asked. */
export const ASK_AFTER_MS = 5000;
/** Tries that failed although the board answers, before the file is dropped with its reason. */
export const MAX_FAILED = 3;
/** The wait before the next try, times the tries that failed so far. */
export const PAUSE_MS = 1000;
/** How often the board is asked for while something in between (a tunnel's 502 page, a hotel's sign-in page) answers for it. */
export const GATEWAY_MS = 5000;
/** Uploads on their way at once. The browser has six connections to the board, and the live updates hold one. */
export const AT_ONCE = 3;
/** On a shared ticket: what its address takes in at a time from one person, so the rest wait here and not on the way. */
export const AT_ONCE_SHARED = 2;

/** `incomplete`: a photo that stops before its end; it is saved as it came. */
export interface Uploaded { url: string; path: string; incomplete?: boolean }
/** What came back: `body` is the parsed JSON, null when it wasn't JSON. */
export interface Answer { status: number; statusText: string; body: unknown }
/** How much of a try is at the board: bytes, null when no such try is open there, "unknown" from a board too old to say. */
export type Arrived = number | null | "unknown";

export interface UploadDeps {
  /** One try. Rejects when no answer came. `moved`: the browser sent more. Must stop when `signal` aborts. */
  send(id: string, signal: AbortSignal, moved: () => void): Promise<Answer>;
  /** Asks the board about a try. */
  arrived(id: string, signal: AbortSignal): Promise<Arrived>;
  /** Hears the board's own count of a try, told every 2 s; gives back how to stop hearing it. */
  told(id: string, fn: (bytes: number) => void): () => void;
  /** Whether the board itself answers. May reject, which means no. */
  boardThere(signal: AbortSignal): Promise<boolean>;
  size: number;
  /** Uploads on their way at once; AT_ONCE when left out. The same for every upload of a page. */
  atOnce?: number;
  /** lib/boardDown. */
  board: { state(): string; suspect(): void; retry(): Promise<boolean>; subscribe(fn: () => void): () => void };
  timers?: { setTimeout(fn: () => void, ms: number): unknown; clearTimeout(id: unknown): void };
}

const BROKEN = "the connection broke off";
const STOPPED = "it stopped on the way";

const aborted = () => new DOMException("Aborted", "AbortError");

/** `p`, but rejecting as soon as `signal` aborts. */
function orAbort<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((yes, no) => {
    if (signal.aborted) {
      p.catch(() => {});
      return no(aborted());
    }
    const stop = () => no(aborted());
    signal.addEventListener("abort", stop, { once: true });
    p.then(yes, no).finally(() => signal.removeEventListener("abort", stop));
  });
}

let going = 0;
const waiting: (() => void)[] = [];
/** A place among the uploads on their way; the answer gives it back. */
async function place(signal: AbortSignal, most: number): Promise<() => void> {
  if (signal.aborted) throw aborted();
  if (going >= most) {
    await new Promise<void>((yes, no) => {
      const go = () => { signal.removeEventListener("abort", stop); yes(); };
      const stop = () => { waiting.splice(waiting.indexOf(go), 1); no(aborted()); };
      waiting.push(go);
      signal.addEventListener("abort", stop, { once: true });
    });
  } else going++;
  return () => {
    const next = waiting.shift();
    // The next one takes over this place.
    if (next) next();
    else going--;
  };
}

let seq = 0;
// Not crypto.randomUUID: it is missing over plain http (a phone on the home network).
const tryId = () => `${Date.now().toString(36)}-${(++seq).toString(36)}-${Math.random().toString(36).slice(2)}`;

const errorOf = (a: Answer) => {
  const said = a.body && typeof a.body === "object" ? (a.body as { error?: unknown }).error : null;
  return typeof said === "string" && said ? said : `${a.status} ${a.statusText}`.trim();
};

/**
 * Sends until the file is up. Rejects with an AbortError when `signal` aborts, with the board's words when it refuses, or
 * with the reason after MAX_FAILED tries. `wanted` is asked before each repeat: false (its line is gone from the text)
 * ends it like an abort.
 */
export async function steadyUpload(deps: UploadDeps, signal: AbortSignal, wanted: () => Promise<boolean> = async () => true): Promise<Uploaded> {
  const t = deps.timers ?? { setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms), clearTimeout: (id: unknown) => clearTimeout(id as ReturnType<typeof setTimeout>) };
  const pause = async (ms: number) => {
    let id: unknown;
    try { await orAbort(new Promise<void>((go) => { id = t.setTimeout(go, ms); }), signal); } finally { t.clearTimeout(id); }
  };

  /** One try, ended once nothing has moved for STILL_MS. */
  const attempt = async (): Promise<Answer> => {
    const id = tryId();
    const ac = new AbortController();
    const stop = () => ac.abort();
    signal.addEventListener("abort", stop, { once: true });
    // Counted in looks, not by the clock: a phone that froze the page for a minute has not waited a minute for the line.
    let still = 0;
    let here = 0;
    let asking = false;
    let timer: unknown;
    const count = (n: number) => {
      // All here: the board has it and is saving it.
      if (n > here || n >= deps.size) still = 0;
      here = Math.max(here, n);
    };
    const look = () => {
      still += TICK_MS;
      if (still >= STILL_MS) return ac.abort();
      if (still >= ASK_AFTER_MS && !asking) {
        asking = true;
        deps.arrived(id, ac.signal).then((n) => {
          if (n === "unknown") still = 0;
          else if (n !== null) count(n);
        }, () => {}).finally(() => { asking = false; });
      }
      timer = t.setTimeout(look, TICK_MS);
    };
    timer = t.setTimeout(look, TICK_MS);
    const deaf = deps.told(id, count);
    try {
      return await orAbort(deps.send(id, ac.signal, () => { still = 0; }), ac.signal);
    } finally {
      deaf();
      t.clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      ac.abort();
    }
  };

  /** Until this page's check says the board answers. */
  const boardUp = async () => {
    if (deps.board.state() === "up") return;
    let off = () => {};
    try {
      await orAbort(new Promise<void>((go) => {
        off = deps.board.subscribe(() => { if (deps.board.state() === "up") go(); });
      }), signal);
    } finally { off(); }
  };

  for (let failed = 0, again = false; ; again = true) {
    if (deps.board.state() !== "up") {
      await boardUp();
      again = true;
    }
    if (again && !(await orAbort(wanted(), signal))) throw aborted();
    const leave = await place(signal, deps.atOnce ?? AT_ONCE);
    let answer: Answer | null = null;
    let why = BROKEN;
    try {
      // The line may have gone while this one waited for its place.
      if (deps.board.state() !== "up") continue;
      answer = await attempt();
    } catch (e) {
      if (signal.aborted) throw aborted();
      if ((e as Error)?.name === "AbortError") why = STOPPED;
    } finally {
      leave();
    }

    if (answer) {
      const { status } = answer;
      const body = answer.body as Partial<Uploaded> | null;
      if (status < 300 && typeof body?.url === "string") return body as Uploaded;
      // A shared ticket's line for files was too long: nothing of it was taken in, so it lines up again.
      const lineFull = status === 429 && (answer.body as { line?: unknown } | null)?.line === true;
      if (refused(answer) && !lineFull) throw new Error(errorOf(answer));
      if (answer.body === null) {
        // Not the board: something in between answered for it. Wait for the board itself.
        for (let there = false; !there;) {
          await pause(GATEWAY_MS);
          const ac = new AbortController();
          const limit = t.setTimeout(() => ac.abort(), STILL_MS);
          there = await orAbort(orAbort(deps.boardThere(ac.signal), ac.signal).catch(() => false), signal)
            .finally(() => t.clearTimeout(limit));
        }
        continue;
      }
      why = errorOf(answer);
    } else {
      // Ask right away: only a try that failed although the board answers counts against the file.
      deps.board.suspect();
      if (!(await orAbort(deps.board.retry(), signal))) continue;
    }
    if (++failed >= MAX_FAILED) throw new Error(why);
    await pause(PAUSE_MS * failed);
  }
}
