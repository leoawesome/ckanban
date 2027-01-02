import { useEffect, useState } from "react";
import { LoadState } from "../components/formParts";
import { api } from "../lib/api";
import type { TicketHit } from "../lib/ticketLinkContext";
import { closeFramedTicket } from "./ticketFrame";

/** The ticket beside the chat (ticketFrame.ts) while there is none to show: it loads, it couldn't, or it isn't there. */
export function FramedState({ board, id, state, onRetry = () => {}, onOpen }: {
  board: string;
  id: string;
  state: "loading" | "missing" | "error" | "found";
  onRetry?: () => void;
  onOpen: (id: string, board: string) => void;
}) {
  const [moved, setMoved] = useState<TicketHit | null>(null);
  // Moved to another board? It is only offered: another board can have its own ticket with this id.
  useEffect(() => {
    if (state !== "missing") return;
    let live = true;
    api.lookupTickets([id], board).then((r) => { const hit = r.tickets?.[id]; if (live && hit && hit.board !== board) setMoved(hit); }, () => {});
    return () => { live = false; };
  }, [state, board, id]);
  // Without a ticket there is no panel to hear Esc.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape" && !e.defaultPrevented) closeFramedTicket(board, id); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [board, id]);
  if (state === "loading" || state === "found") return <LoadState error={null} rows={4} onRetry={() => location.reload()} />;
  if (state === "error") return <LoadState error="the board didn't answer." onRetry={onRetry} />;
  return (
    <div className="empty framed-gone" role="status">
      <h2>This ticket isn’t here any more</h2>
      <p>{moved ? "It was deleted or moved to another board." : "It was deleted or moved to another board."}</p>
      {moved && <button type="button" className="btn" onClick={() => onOpen(id, moved.board)}>Open “{moved.title}” on {moved.boardName}</button>}
    </div>
  );
}
