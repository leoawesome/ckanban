import { useState } from "react";
import { api, type Idea, type IdeaCard } from "../../lib/api";
import { CheckIcon } from "../../components/icons";

/**
 * One idea a run left alone: its title and why, then Make a ticket (a new Backlog ticket at once) and Dismiss. Once
 * answered: "Made into a ticket" with Open, or "Dismissed". Used by the card's ideas chip and the chat's ideas box.
 */
export function IdeaRow({ slug, ticketId, idea, card, onOpenTicket, onError }: {
  slug: string;
  ticketId: string;
  idea: Idea;
  card?: IdeaCard;
  onOpenTicket?: (id: string) => void;
  onError?: (msg: string) => void;
}) {
  const [busy, setBusy] = useState<"ticket" | "dismissed" | null>(null);
  const answer = async (state: "ticket" | "dismissed") => {
    setBusy(state);
    try {
      await api.answerIdea(slug, ticketId, idea.id, state);
    } catch (e: any) {
      onError?.(e.message);
    } finally {
      setBusy(null);
    }
  };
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
      ) : card?.state === "dismissed" ? (
        <div className="idea-done">Dismissed</div>
      ) : (
        <div className="idea-acts">
          <button type="button" className="btn primary small" disabled={!!busy} onClick={(e) => { e.stopPropagation(); void answer("ticket"); }}>
            {busy === "ticket" ? "Making…" : "Make a ticket"}
          </button>
          <button type="button" className="btn ghost small" disabled={!!busy} onClick={(e) => { e.stopPropagation(); void answer("dismissed"); }}>
            {busy === "dismissed" ? "Dismissing…" : "Dismiss"}
          </button>
        </div>
      )}
    </li>
  );
}
