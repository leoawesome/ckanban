import { useLayoutEffect, useRef, useState, type RefObject } from "react";

// One request owns the mounted draft. Stopping the wait cannot undo a server write.
export function useDraftSave(input: RefObject<HTMLTextAreaElement>, check: string) {
  const active = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useLayoutEffect(() => () => active.current?.abort(), []);
  useLayoutEffect(() => {
    if (error) input.current?.focus();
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
      setError("No reply after 30 seconds. " + check);
    }, 30_000);
    request.signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
    try {
      await write(request.signal);
    } catch (e) {
      if (request.signal.aborted) return;
      const message = e instanceof Error ? e.message : "No reply.";
      const status = (e as { status?: number })?.status;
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
