import { useLayoutEffect, useRef, useSyncExternalStore } from "react";

import { forget, loadSaved, save } from "../../lib/drafts";
import type { PickedMention } from "../../lib/api/types/guests";

export type SendMode = { expectedFace?: string; mentions?: PickedMention[]; fresh?: boolean; keep?: boolean; typed?: false; restartEligible?: boolean };
type Failure = { text: string; mode: SendMode; reason: string; uncertain: boolean; busy?: boolean };

// The request can outlive its composer. Keep only unresolved failures in this tab.
// Show one at a time so repeated failures never push the composer off screen.
const queues = new Map<string, Map<symbol, Failure>>();
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
// Quick chat failures can outlive both the panel and a reload. Keep them
// separate from newer typing and scoped to this tab, like the in-memory queue.
function tabStore() {
  try { return sessionStorage; } catch { return null; }
}
function change(key: string, id: symbol, value?: Failure) {
  const queue = queues.get(key) ?? new Map<symbol, Failure>();
  const persist = value?.mode.expectedFace ?? queue.get(id)?.mode.expectedFace;
  if (value) queue.set(id, value);
  else queue.delete(id);
  if (queue.size) queues.set(key, queue);
  else queues.delete(key);
  if (persist) {
    if (queue.size) save(tabStore(), key + ".failed", [...queue.values()]);
    else forget(tabStore(), key + ".failed");
  }
  listeners.forEach(listener => listener());
}

export function useSendRecovery(key: string, draft: string, restoreFailures = false) {
  useLayoutEffect(() => {
    if (!restoreFailures || queues.has(key)) return;
    const saved = loadSaved<Failure[]>(tabStore(), key + ".failed");
    if (!Array.isArray(saved)) return;
    const queue = new Map<symbol, Failure>();
    for (const f of saved) {
      if (typeof f?.text !== "string" || typeof f.mode?.expectedFace !== "string" || typeof f.reason !== "string") continue;
      queue.set(Symbol(), f.busy
        ? { ...f, busy: false, uncertain: true, reason: "Delivery unknown. Check chat history before retrying." }
        : f);
    }
    if (queue.size) {
      queues.set(key, queue);
      listeners.forEach(listener => listener());
    }
  }, [key, restoreFailures]);
  const failure = useSyncExternalStore(subscribe, () => queues.get(key)?.values().next().value);
  const current = useRef({ key, draft, revision: 0 });
  useLayoutEffect(() => {
    const prev = current.current;
    current.current = { key, draft, revision: prev.revision + Number(key !== prev.key || draft !== prev.draft) };
  }, [key, draft]);
  useLayoutEffect(() => () => { current.current.revision++; }, [key]);

  function start(text: string, mode: SendMode, retry?: Failure) {
    const queue = queues.get(key);
    const id = retry ? queue?.keys().next().value : Symbol();
    if (!id || (retry && (retry.busy || queue?.get(id) !== retry))) return;
    if (retry) change(key, id, { ...retry, busy: true });
    const revision = current.current.revision;
    return {
      success() { if (retry) change(key, id); },
      fail(error: { status?: number; message: string }, restore: () => void) {
        const now = current.current;
        // A timeout or gateway failure can follow acceptance. A later refusal
        // of a retry cannot resolve that earlier uncertainty.
        const rejected = error.status !== undefined && error.status >= 400 && error.status < 500 && error.status !== 408;
        const uncertain = !!retry?.uncertain || !rejected;
        // Only the single change from the submitted value to empty is safe.
        if (!retry && (!mode.fresh || mode.mentions?.length) && rejected && now.key === key && now.draft === "" && now.revision === revision + 1) {
          restore();
          return true;
        }
        const warning = "Delivery unknown. Check chat history before retrying.";
        const reason = uncertain ? warning + (rejected ? " " + error.message : "") : error.message;
        change(key, id, { text, mode, uncertain, reason });
        return false;
      },
    };
  }
  function dismiss() {
    const queue = queues.get(key);
    const id = queue?.keys().next().value;
    if (id && failure && !failure.busy && queue?.get(id) === failure) change(key, id);
  }
  return { failure, start, dismiss };
}

export function SendRecovery({ failure, retry, dismiss, disabled, focus }: {
  failure?: Failure; retry: () => void; dismiss: () => void; disabled: boolean; focus: () => void;
}) {
  if (!failure) return null;
  return (
    <div className="banner warn inline recovery send-recovery" role="alert">
      <span tabIndex={0}>{failure.reason}<br /><strong>{failure.text}</strong></span>
      <button className="btn small" aria-label="Retry failed message" disabled={disabled || failure.busy}
        onClick={() => { focus(); retry(); }}>{failure.busy ? "Retrying…" : "Retry"}</button>
      <button className="btn small" disabled={failure.busy} onClick={() => { focus(); dismiss(); }}>Dismiss</button>
    </div>
  );
}
