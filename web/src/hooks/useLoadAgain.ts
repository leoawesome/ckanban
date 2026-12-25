import { useCallback, useEffect, useRef } from "react";
import { boardDown, NO_ANSWER } from "../lib/boardDown";

/**
 * A view that shows "Couldn't load ..." loads by itself once the board answers again. One new try for each error shown,
 * until a load works or the user taps Retry: a request that keeps failing while the board's small check answers would
 * otherwise be asked for ever. `error`: the message shown, null when none. Returns what Retry calls.
 */
export function useLoadAgain(error: string | null, load: () => void): () => void {
  const fn = useRef(load);
  fn.current = load;
  const tried = useRef(false);
  const lost = error === NO_ANSWER;
  useEffect(() => {
    if (!lost) return;
    tried.current = false;
    const again = () => {
      if (tried.current || boardDown.state() !== "up") return;
      tried.current = true;
      fn.current();
    };
    // It may have answered between the failed request and this moment.
    again();
    return boardDown.subscribe(again);
  }, [lost]);
  return useCallback(() => {
    tried.current = false;
    fn.current();
  }, []);
}
