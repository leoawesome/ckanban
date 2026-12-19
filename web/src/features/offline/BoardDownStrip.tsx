import { useEffect, useState, useSyncExternalStore } from "react";
import { onLost, onReconnect } from "../../lib/api";
import { boardDown, type DownState } from "../../lib/boardDown";

/** This page's view of whether the board answers (see lib/boardDown.ts). */
export function useBoardDown(): DownState {
  const state = useSyncExternalStore(boardDown.subscribe, boardDown.state);
  useEffect(() => {
    // The live connection dropping starts the checks even when the page asks nothing; it coming back means up.
    const offLost = onLost(() => boardDown.suspect());
    const offBack = onReconnect(() => boardDown.answered());
    return () => {
      offLost();
      offBack();
    };
  }, []);
  return state;
}

/** Silence tells us how long the page has been waiting, not why the board is unreachable. */
export function BoardDownStrip({ state }: { state: DownState }) {
  const [trying, setTrying] = useState(false);
  if (state === "down") {
    return (
      <div className="banner down-strip" role="status" aria-live="polite">
        <span className="update-line"><span className="spinner" aria-hidden />Can't reach the board. Retrying automatically.</span>
      </div>
    );
  }
  if (state !== "gaveUp") return null;
  const retry = async () => {
    setTrying(true);
    try {
      await boardDown.retry();
    } finally {
      setTrying(false);
    }
  };
  return (
    <div className="banner down-strip fail has-action" role="alert">
      <span>Still can't reach the board. Check your connection and make sure the computer running the board is online. This page will keep checking. If the board won't open on that computer either, run <code>ckanban fix</code> there.</span>
      <button className="btn" disabled={trying} onClick={() => void retry()}>{trying ? "Trying…" : "Try again"}</button>
    </div>
  );
}
