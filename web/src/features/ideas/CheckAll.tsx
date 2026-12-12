import { useRef, useState } from "react";
import type { Idea } from "../../lib/api";
import { checkIdeas } from "./checkIdeas";
import { checkAllText } from "./ideasText";

/**
 * "Check all N and do the good ones": one chat message about every open idea in the box, each marked as being checked.
 * Shown when 2 or more are open. `onBusy` lets the box hold its rows' buttons while it sends.
 */
export function CheckAll({ slug, ticketId, open, onBusy, onDone, onError }: {
  slug: string;
  ticketId: string;
  open: Idea[];
  onBusy?: (busy: boolean) => void;
  onDone?: () => void;
  onError?: (msg: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const going = useRef(false);
  if (open.length < 2 && !busy) return null;
  const go = async () => {
    if (going.current) return;
    going.current = true;
    setBusy(true);
    onBusy?.(true);
    try {
      await checkIdeas(slug, ticketId, open);
      onDone?.();
    } catch (e: any) {
      onError?.(e.message);
    } finally {
      going.current = false;
      setBusy(false);
      onBusy?.(false);
    }
  };
  return (
    <button type="button" className="btn small idea-check-all" disabled={busy} onClick={(e) => { e.stopPropagation(); void go(); }}>
      {busy ? "Sending…" : checkAllText(open.length)}
    </button>
  );
}
