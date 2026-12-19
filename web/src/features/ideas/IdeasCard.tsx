import type { Idea, IdeaCard } from "../../lib/api";
import { BulbIcon } from "../../components/icons";
import { CheckAll, useCheckAll } from "./CheckAll";
import { IdeaRow } from "./IdeaRow";
import { IDEAS_TITLE } from "./ideasText";

/** One run's ideas in the ticket's chat, placed by time after the run's reply; answered ones stay, marked. */
type Props = {
  slug: string;
  ticketId: string;
  ideas: Idea[];
  cards?: Record<string, IdeaCard>;
  onOpenTicket?: (id: string) => void;
  onError?: (msg: string) => void;
};

export function IdeasCard(props: Props) {
  return <Content key={JSON.stringify([props.slug, props.ticketId])} {...props} />;
}

function Content({ slug, ticketId, ideas, cards, onOpenTicket, onError }: Props) {
  const open = ideas.filter((i) => !cards?.[i.id]);
  const check = useCheckAll(slug, ticketId, open);
  return (
    <div className="ideas-box" role="group" aria-label={IDEAS_TITLE}>
      <div className="ideas-box-title"><BulbIcon size={14} /> {IDEAS_TITLE}</div>
      <CheckAll check={check} />
      <ul className="idea-list">
        {ideas.map((i) => <IdeaRow key={i.id} slug={slug} ticketId={ticketId} idea={i} card={cards?.[i.id]} confirmed={check.confirmed(i.id, cards?.[i.id])} onCheck={check.single} boxBusy={check.busy} onOpenTicket={onOpenTicket} onError={onError} />)}
      </ul>
    </div>
  );
}
