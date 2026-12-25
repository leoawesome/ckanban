import { useRef, useState } from "react";
import { asSentence } from "./shareText";

const reason = (e: unknown) => asSentence(e instanceof Error ? e.message : String(e));

/** One tap at a time: which one is on its way, and why the last one didn't work. */
export function useStep<K extends string>() {
  const [busy, setBusy] = useState<K | null>(null);
  const [error, setError] = useState<string | null>(null);
  // A ref too: a double tap comes before the buttons are drawn as disabled.
  const acting = useRef(false);
  const step = async (what: K, run: () => Promise<void>) => {
    if (acting.current) return;
    acting.current = true;
    setBusy(what);
    setError(null);
    try {
      await run();
    } catch (e) {
      setError(reason(e));
    } finally {
      acting.current = false;
      setBusy(null);
    }
  };
  return { busy, error, setError, step };
}
