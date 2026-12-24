import { useLayoutEffect, useRef, useState, type RefObject } from "react";

import { refused } from "../lib/refused";

// One request owns the mounted draft. Stopping the wait cannot undo a server write.
// `safe`: a repeat can't do it twice, so without a clear answer `check` is all there is to say. `was`: what a form that
// comes back says from the start.
export function useDraftSave(input: RefObject<HTMLTextAreaElement>, check: string, { safe = false, was = "" } = {}) {
  const active = useRef<AbortController | null>(null);
  const shown = useRef(was);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(was);
  useLayoutEffect(() => () => active.current?.abort(), []);
  useLayoutEffect(() => {
    if (error && error !== shown.current) input.current?.focus();
    shown.current = error;
  }, [error, input]);

  async function save(write: (signal: AbortSignal) => Promise<void>) {
    if (active.current) return;
    const request = new AbortController();
    active.current = request;
    setBusy(true);
    setError("");
    const timer = setTimeout(() => {
      request.abort();
      active.current = null;
      setBusy(false);
      setError(safe ? check : "No reply after 30 seconds. " + check);
    }, 30_000);
    request.signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
    try {
      await write(request.signal);
    } catch (e) {
      if (request.signal.aborted) return;
      const message = e instanceof Error ? e.message : "No reply.";
      const status = (e as { status?: number })?.status;
      if (safe) {
        const said = typeof (e as { body?: { error?: unknown } })?.body?.error === "string";
        return setError((e as { settled?: true })?.settled || refused(e as object) ? message : said ? message + " " + check : check);
      }
      setError(status && status < 500 ? message : message + " " + check);
    } finally {
      clearTimeout(timer);
      if (active.current === request) {
        active.current = null;
        setBusy(false);
      }
    }
  }
  return { busy, error, save, clearError: () => setError("") };
}
