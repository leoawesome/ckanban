import { useEffect, useRef } from "react";
import { useLayer } from "../lib/layers";
import { goPages, type GoPage } from "./keynav";

/**
 * The "Go to…" list (G, computers only): a letter opens its page, a click on a row does too. The keys themselves are in
 * useAppKeys.ts, which hears them before anything under the list. `board`: a board is open (else its pages are left out); `chat`: the
 * Chat page is on.
 */
export function GoTo({ board, chat, onClose }: { board: boolean; chat: boolean; onClose: (page?: GoPage) => void }) {
  const box = useRef<HTMLDivElement>(null);
  useLayer(() => onClose());
  useEffect(() => {
    // Read out by screen readers; closing gives the keyboard back.
    box.current?.focus({ preventScroll: true });
    const onDown = (e: MouseEvent) => {
      if (!box.current?.contains(e.target as Node)) onClose();
    };
    document.addEventListener("mousedown", onDown, true);
    return () => document.removeEventListener("mousedown", onDown, true);
  }, [onClose]);
  return (
    <div ref={box} className="goto" role="dialog" aria-label="Go to" aria-describedby="goto-how" tabIndex={-1}>
      <p id="goto-how">Go to… press a letter, or Esc to cancel</p>
      <div className="goto-grid">
        {goPages(board, chat).map((p) => (
          <button key={p.id} type="button" className="menu-item" onClick={() => onClose(p.id)}>
            <span className="menu-label">{p.label}</span><kbd>{p.key}</kbd>
          </button>
        ))}
      </div>
    </div>
  );
}
