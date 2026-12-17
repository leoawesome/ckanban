import { useDeskName } from "../ticket/DeskName";
import { useRef, useState } from "react";
import { api, type Idea, type IdeaCard } from "../../lib/api";
import { CheckIcon } from "../../components/icons";
import { checkIdeas } from "./checkIdeas";

/**
 * One idea a run left alone: its title and why, then Check and do it here (a chat message asking this ticket's Claude
 * to judge it and do it if it makes sense), Make a ticket (a new Backlog ticket at once) and Dismiss. Once answered:
 * "Claude is checking this on this ticket", "Made into a ticket" with Open, or "Dismissed". Used by the card's ideas
 * chip and the chat's ideas box. `boxBusy`: the box's Check all is sending, so this row's buttons wait.
 */
export function IdeaRow({ slug, ticketId, idea, card, boxBusy, onOpenTicket, onError }: {
  slug: string;
  ticketId: string;
  idea: Idea;
  card?: IdeaCard;
  boxBusy?: boolean;
  onOpenTicket?: (id: string) => void;
  onError?: (msg: string) => void;
}) {
  const { Who } = useDeskName();
  const [busy, setBusy] = useState<"doing" | "ticket" | "dismissed" | null>(null);
  // Set before the first await, so a double tap within one render sends once.
  const going = useRef(false);
  const answer = async (state: "doing" | "ticket" | "dismissed") => {
    if (going.current) return;
    going.current = true;
    setBusy(state);
    try {
      if (state === "doing") await checkIdeas(slug, ticketId, [idea]);
      else await api.answerIdea(slug, ticketId, idea.id, state);
    } catch (e: any) {
      onError?.(e.message);
    } finally {
      going.current = false;
      setBusy(null);
    }
  };
  const off = !!busy || !!boxBusy;
  return (
    <li className={`idea${card ? ` ${card.state}` : ""}`}>
      <div className="idea-title">{idea.title}</div>
      {idea.why && <div className="idea-why">{idea.why}</div>}
      {card?.state === "ticket" ? (
        <div className="idea-done">
          <CheckIcon size={14} /> Made into a Backlog ticket
          {card.ticketId && onOpenTicket && (
            <button type="button" className="btn ghost small" onClick={(e) => { e.stopPropagation(); onOpenTicket(card.ticketId!); }}>Open</button>
          )}
        </div>
      ) : card?.state === "doing" ? (
        <div className="idea-done checking">{Who} is checking this on this ticket</div>
      ) : card?.state === "dismissed" ? (
        <div className="idea-done">Dismissed</div>
      ) : (
        <div className="idea-acts">
          <button type="button" className="btn primary small" disabled={off} onClick={(e) => { e.stopPropagation(); void answer("doing"); }}>
            {busy === "doing" ? "Sending…" : "Check and do it here"}
          </button>
          <button type="button" className="btn small" disabled={off} onClick={(e) => { e.stopPropagation(); void answer("ticket"); }}>
            {busy === "ticket" ? "Making…" : "Make a ticket"}
          </button>
          <button type="button" className="btn ghost small" disabled={off} onClick={(e) => { e.stopPropagation(); void answer("dismissed"); }}>
            {busy === "dismissed" ? "Dismissing…" : "Dismiss"}
          </button>
        </div>
      )}
    </li>
  );
}
