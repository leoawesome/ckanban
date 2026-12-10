import type { Ticket } from "../../lib/api";
import { BulbIcon } from "../../components/icons";
import { ChipPopover } from "../board/ChipPopover";
import { IdeaRow } from "./IdeaRow";
import { IDEAS_TITLE, IDEAS_WHY, ideasChipText, openIdeas } from "./ideasText";

/** The card's "N ideas" chip: a click lists the open ideas, each with Make a ticket and Dismiss. Hidden when none. */
export function IdeasChip({ slug, ticket, disabled, onOpenTicket, onError }: {
  slug?: string;
  ticket: Pick<Ticket, "id" | "ideas" | "ideaCards">;
  disabled?: boolean;
  onOpenTicket?: (id: string) => void;
  onError?: (msg: string) => void;
}) {
  const open = openIdeas(ticket);
  if (!slug || open.length === 0) return null;
  return (
    <ChipPopover chipClass="same-files ideas" chipTitle="Changes Claude left alone because this ticket didn't ask for them. Click to see them."
      chip={<><BulbIcon size={12} />{ideasChipText(open.length)}</>}
      label={IDEAS_TITLE} disabled={disabled} focus=".idea .btn.primary">
      {(close) => (
        <>
          <h3>{IDEAS_TITLE}</h3>
          <p className="sf-why">{IDEAS_WHY}</p>
          <ul className="idea-list">
            {open.map((i) => (
              <IdeaRow key={i.id} slug={slug} ticketId={ticket.id} idea={i} onError={onError}
                onOpenTicket={onOpenTicket && ((id) => { close(); onOpenTicket(id); })} />
            ))}
          </ul>
        </>
      )}
    </ChipPopover>
  );
}
