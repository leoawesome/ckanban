import type { Idea, IdeaCard } from "../../lib/api";
import { BulbIcon } from "../../components/icons";
import { IdeaRow } from "./IdeaRow";
import { IDEAS_TITLE } from "./ideasText";

/** One run's ideas in the ticket's chat, placed by time after the run's reply; answered ones stay, marked. */
export function IdeasCard({ slug, ticketId, ideas, cards, onOpenTicket, onError }: {
  slug: string;
  ticketId: string;
  ideas: Idea[];
  cards?: Record<string, IdeaCard>;
  onOpenTicket?: (id: string) => void;
  onError?: (msg: string) => void;
}) {
  return (
    <div className="ideas-box" role="group" aria-label={IDEAS_TITLE}>
      <div className="ideas-box-title"><BulbIcon size={14} /> {IDEAS_TITLE}</div>
      <ul className="idea-list">
        {ideas.map((i) => <IdeaRow key={i.id} slug={slug} ticketId={ticketId} idea={i} card={cards?.[i.id]} onOpenTicket={onOpenTicket} onError={onError} />)}
      </ul>
    </div>
  );
}
