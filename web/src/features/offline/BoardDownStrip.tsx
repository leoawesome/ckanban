import { useEffect, useState, useSyncExternalStore } from "react";
import { onLost, onReconnect } from "../../lib/api";
import { boardDown, type DownState } from "../../lib/boardDown";
import { machine } from "../../lib/host";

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

/**
 * Under the header while the board doesn't answer: amber "restarting itself" (the page comes back on its own), then
 * after about 5 minutes red "couldn't restart itself" with Try again. App fades the board behind it.
 */
export function BoardDownStrip({ state }: { state: DownState }) {
  const [trying, setTrying] = useState(false);
  if (state === "down") {
    return (
      <div className="banner down-strip" role="status" aria-live="polite">
        <span className="update-line"><span className="spinner" aria-hidden />The board is restarting itself. This page comes back on its own.</span>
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
      <span>The board couldn't restart itself after 3 tries. Ask Claude Code to run <code>ckanban fix</code>, or restart your {machine()}.</span>
      <button className="btn" disabled={trying} onClick={() => void retry()}>{trying ? "Trying…" : "Try again"}</button>
    </div>
  );
}
