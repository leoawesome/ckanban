import { useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react";

import { browserStore, forget, loadSaved, MAX_AGE, save, SEND_PREFIX } from "../../lib/drafts";
import { refused } from "../../lib/refused";
import type { PickedMention } from "../../lib/api/types/guests";
import type { Found } from "./findSent";

export type SendMode = { expectedFace?: string; mentions?: PickedMention[]; fresh?: boolean; keep?: boolean; typed?: boolean; own?: string; restartEligible?: boolean;
  /** Chat page: the reply a suggested answer stood under. */
  answers?: string };
/** A message the board hasn't confirmed, refused into the box, or the user dismissed. */
export type Failure = {
  /** Its first request's id; `requestId` is the one its next Retry repeats. */
  id: string; requestId?: string;
  text: string; mode: SendMode; reason: string;
  /** Some try ended without a clear answer, so it may have gone in. */
  uncertain: boolean;
  /** A try the board couldn't tell from a repeat (no id): Retry isn't known to be safe. */
  blind?: boolean;
  /** It went in and was taken out of the chat since: sending it again is a new message. */
  removed?: boolean;
  /** The first try is on its way (no box yet), or a Retry is. */
  sending?: boolean; busy?: boolean;
  /** First sent with this id, and last changed (ms). */
  since: number; at: number;
};

/** A send gives up after this long. Only safe because the board takes a repeated id once. */
export const SEND_LIMIT_MS = 30_000;
const SAFE = "This may not have been sent. Retry is safe: it won't go in twice.";
const BLIND = "Delivery unknown. Check chat history before retrying.";
const REMOVED = "This went in earlier and was removed since.";

/** Throws unless the answer is the board's own (its ticket or chat): something between could have answered 200. */
export function checkAnswer(answer: { id?: string } | undefined) {
  if (typeof answer?.id !== "string") throw new Error("No clear answer from the board. Check the chat before sending again.");
}

/** The board forgets an id after `MAX_AGE`, and with it goes the promise. */
const promises = (f: Failure) => f.uncertain && !f.blind;
const aged = (f: Failure): Failure => promises(f) && Date.now() - f.since >= MAX_AGE ? { ...f, blind: true, reason: BLIND } : f;

// The request can outlive its composer, the page and the tab. Each message has its own entry in localStorage, so tabs
// never overwrite each other's; this map is what the page draws, and all there is when storage is blocked or full.
// Show one at a time so repeated failures never push the composer off screen.
const queues = new Map<string, Map<string, Failure>>();
/** This page's own requests on their way: only their answer settles them. */
const flying = new Set<string>();
/** Entries that did reach storage: gone from there means another tab settled them. */
const stored = new Set<string>();
const timers = new Map<string, ReturnType<typeof setTimeout>>();
/** Chats this page restores messages for. */
const watched = new Set<string>();
const listeners = new Set<() => void>();
const prefixOf = (key: string) => `${SEND_PREFIX}${key}|`;

function subscribe(listener: () => void) {
  if (!listeners.size) addEventListener("storage", onStorage);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) removeEventListener("storage", onStorage);
  };
}
/** Another tab changed something (no key: storage was cleared). */
function onStorage(e: StorageEvent) {
  for (const key of watched) if (!e.key || e.key.startsWith(prefixOf(key))) restore(key);
}
function show(key: string, queue: Map<string, Failure>) {
  if (queue.size) queues.set(key, queue);
  else queues.delete(key);
  listeners.forEach((listener) => listener());
}
function put(key: string, f: Failure) {
  // Its age counts from the first try: the board forgets an id after the same time (`prune`, sent_ids.rs).
  save(browserStore(), prefixOf(key) + f.id, f, f.since);
  if (loadSaved(browserStore(), prefixOf(key) + f.id)) stored.add(f.id);
  show(key, (queues.get(key) ?? new Map<string, Failure>()).set(f.id, f));
  arm(key);
}
function drop(key: string, id: string) {
  forget(browserStore(), prefixOf(key) + id);
  stored.delete(id);
  const queue = queues.get(key);
  if (queue?.delete(id)) show(key, queue);
}

/** Failed messages an older page kept for this tab only, without an id. */
function moveOld(key: string) {
  try {
    const old = loadSaved<Failure[]>(sessionStorage, key + ".failed");
    forget(sessionStorage, key + ".failed");
    if (!Array.isArray(old)) return;
    for (const f of old) {
      if (typeof f?.text !== "string" || !f.mode || typeof f.reason !== "string") continue;
      const id = crypto.randomUUID(), blind = !!f.uncertain || !!f.busy, now = Date.now();
      put(key, { id, requestId: id, text: f.text, mode: f.mode, reason: blind ? BLIND : f.reason, uncertain: blind, blind, since: now, at: now });
    }
  } catch {}
}

/** A new chat was made: its other unsent messages (`ids`) go on in it. Only Retry sends them. */
function moveToMade(from: string, to: string, ids: string[], face: string) {
  // Another tab may have sent, dismissed or moved one since: storage events come late.
  restore(from);
  const now = Date.now();
  ids.forEach((id, i) => {
    const f = queues.get(from)?.get(id);
    // One on its way, here or in another tab, still settles where it was sent.
    if (!f || f.sending || f.busy) return;
    // Its first try had no id the board knows, so an unclear one stays without the promise. `i` keeps their order in storage.
    put(to, { ...f, requestId: id, mode: { ...f.mode, expectedFace: face }, blind: f.uncertain, reason: f.uncertain ? BLIND : f.reason, since: now + i, at: now });
    drop(from, id);
  });
}

/** Takes over what storage says about this chat's messages. One still on its way (from before a reload, or in another
 *  tab) counts as failed only once its time is up. */
function restore(key: string) {
  const store = browserStore();
  const queue = new Map(queues.get(key));
  const saved = new Set<string>();
  const now = Date.now();
  for (let i = 0; store && i < store.length; i++) {
    const k = store.key(i);
    if (!k?.startsWith(prefixOf(key))) continue;
    const f = loadSaved<Failure>(store, k);
    if (typeof f?.text !== "string" || typeof f.id !== "string" || !f.mode || flying.has(f.id)) continue;
    saved.add(f.id);
    stored.add(f.id);
    const left = f.at + SEND_LIMIT_MS - now;
    const going = (f.sending || f.busy) && left > 0 && left <= SEND_LIMIT_MS;
    queue.set(f.id, going || !(f.sending || f.busy) ? f : { ...f, sending: false, busy: false, uncertain: true, reason: f.blind ? BLIND : SAFE });
  }
  for (const id of queue.keys()) if (stored.has(id) && !saved.has(id) && !flying.has(id)) queue.delete(id);
  for (const [id, f] of queue) if (!flying.has(id)) queue.set(id, aged(f));
  show(key, new Map([...queue].sort(([, a], [, b]) => a.since - b.since)));
  arm(key);
}
/** Looks again when the next message's time is up: another page's send, or the promise. */
function arm(key: string) {
  clearTimeout(timers.get(key));
  const now = Date.now();
  const due = [...queues.get(key)?.values() ?? []].filter((f) => !flying.has(f.id))
    .flatMap((f) => f.sending || f.busy ? [f.at + SEND_LIMIT_MS - now] : promises(f) ? [f.since + MAX_AGE - now] : []);
  if (due.length) timers.set(key, setTimeout(() => restore(key), Math.max(0, Math.min(...due))));
}

/** `known`: the board takes a repeated message here once. Not in a new chat: its messages are kept too, without that promise. */
export function useSendRecovery(key: string, draft: string, known: boolean) {
  useLayoutEffect(() => {
    watched.add(key);
    if (known) moveOld(key);
    restore(key);
  }, [key, known]);
  const failure = useSyncExternalStore(subscribe, () => {
    for (const f of queues.get(key)?.values() ?? []) if (!f.sending) return f;
  });
  // As one text: a new list each time would never count as unchanged, and React would draw without end.
  const behind = useSyncExternalStore(subscribe, () => JSON.stringify([...queues.get(key)?.values() ?? []].filter((f) => !f.sending).slice(1).map((f) => f.text)));
  const others = useMemo(() => JSON.parse(behind) as string[], [behind]);
  const current = useRef({ key, draft, revision: 0 });
  useLayoutEffect(() => {
    const prev = current.current;
    current.current = { key, draft, revision: prev.revision + Number(key !== prev.key || draft !== prev.draft) };
  }, [key, draft]);
  useLayoutEffect(() => () => { current.current.revision++; }, [key]);

  function start(text: string, mode: SendMode, retry?: Failure) {
    const last = retry && queues.get(key)?.get(retry.id);
    if (retry && (!last || last.busy)) return;
    // The timer didn't get to it (a computer asleep): the first press only changes the words.
    if (last && aged(last) !== last) return void put(key, aged(last));
    const now = Date.now();
    // Taken now: what is written after another press of New chat isn't part of the chat this one makes.
    const others = [...queues.get(key)?.keys() ?? []].filter((id) => id !== last?.id);
    // After an unclear try the id stays, also when a later one is refused: the first may have gone in.
    const same = last?.uncertain ? last : undefined;
    const requestId = known ? same?.requestId || crypto.randomUUID() : undefined;
    const sent: Failure = {
      id: last?.id ?? requestId ?? crypto.randomUUID(), requestId, text, mode, reason: last?.reason ?? "",
      uncertain: !!same, blind: !known || same?.blind, since: same?.since ?? now, at: now,
      ...(last ? { busy: true } : { sending: true }),
    };
    const limit = known ? new AbortController() : undefined;
    const timer = limit && setTimeout(() => limit.abort(), SEND_LIMIT_MS);
    flying.add(sent.id);
    put(key, sent);
    const revision = current.current.revision;
    const ended = () => {
      clearTimeout(timer);
      flying.delete(sent.id);
    };
    return {
      requestId, signal: limit?.signal,
      success() {
        ended();
        drop(key, sent.id);
      },
      /** It made the chat with this key: the other messages unsent when it left wait there, meant for `face`. */
      made(to: string, face: string) { moveToMade(key, to, others, face); },
      /** The board will never take it: no Retry is left. */
      giveUp() { drop(key, sent.id); },
      /** The board had it before (`find` looks where it is now): settled only when it is still there. */
      async repeated(find: Promise<Found>) {
        const late = new Promise<Found>((done) => limit?.signal.addEventListener("abort", () => done("later")));
        const found = await Promise.race([find.catch(() => "later" as const), late]);
        ended();
        if (found === "in") return drop(key, sent.id);
        const removed = found === "removed";
        put(key, aged({ ...sent, busy: false, sending: false, removed, uncertain: !removed, at: Date.now(),
          reason: removed ? REMOVED : found === "later" && !sent.blind ? SAFE : BLIND }));
      },
      /** True: refused and nothing to keep (the words are back in the box, or still on the button the user tapped, for
       *  which there is no `toBox`), so the caller says why. */
      fail(error: { status?: number; message: string; body?: unknown }, toBox?: () => void) {
        ended();
        const now = current.current;
        // Only the board's own refusal is one: a timeout, a gateway's page or a cut line can follow acceptance.
        const rejected = refused(error);
        // Only the single change from the submitted value to empty is safe.
        if (!last && rejected && (!toBox || ((!mode.fresh || mode.mentions?.length) && now.key === key && now.draft === "" && now.revision === revision + 1))) {
          toBox?.();
          drop(key, sent.id);
          return true;
        }
        const uncertain = sent.uncertain || !rejected;
        // Whatever the board itself said, also with a 500 ("No space left on the disk"). A gateway's page says nothing.
        const said = typeof (error.body as { error?: unknown } | undefined)?.error === "string";
        const reason = uncertain ? (sent.blind ? BLIND : SAFE) + (said ? " " + error.message : "") : error.message;
        put(key, { ...sent, sending: false, busy: false, uncertain, reason, at: Date.now() });
        return false;
      },
    };
  }
  function dismiss() {
    if (failure && !failure.busy) drop(key, failure.id);
  }
  return { failure, others, start, dismiss };
}

/** For this long after one message took another's place, a tap on Retry or Dismiss was meant for the one before. */
const SWAP_GUARD_MS = 700;

/** `others`: the unsent messages behind this one, in order. They are only named: each gets its own Retry when its turn comes. */
export function SendRecovery({ failure, others = [], retry, dismiss, disabled, focus }: {
  failure?: Failure; others?: string[]; retry: () => void; dismiss: () => void; disabled: boolean; focus: () => void;
}) {
  // The buttons don't look off meanwhile, which would flicker. The first message to appear has no wait.
  const shown = useRef({ id: failure?.id, swappedAt: -Infinity });
  useLayoutEffect(() => {
    const before = shown.current;
    if (before.id !== failure?.id) shown.current = { id: failure?.id, swappedAt: before.id && failure ? performance.now() : -Infinity };
  }, [failure?.id]);
  const unlessSwapped = (act: () => void) => () => {
    focus();
    if (performance.now() - shown.current.swappedAt >= SWAP_GUARD_MS) act();
  };
  if (!failure) return null;
  return (
    <div className="banner warn inline recovery send-recovery" role="alert">
      <span tabIndex={0}>{failure.reason}<br /><strong>{failure.text}</strong>
        {/* Stays in sight when the first one is long and scrolls. */}
        {others.length > 0 && <small className="helper-line" style={{ position: "sticky", bottom: 0, background: "var(--surface-2)" }}>
          {others.length === 1 ? "1 more waits" : `${others.length} more wait`} behind it: {others[0]}
        </small>}</span>
      <button className="btn small" aria-label={failure.removed ? undefined : "Retry failed message"} disabled={disabled || failure.busy}
        onClick={unlessSwapped(retry)}>{failure.busy ? "Retrying…" : failure.removed ? "Send again" : "Retry"}</button>
      <button className="btn small" disabled={failure.busy} onClick={unlessSwapped(dismiss)}>Dismiss</button>
    </div>
  );
}
