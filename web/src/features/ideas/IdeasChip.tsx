import { useDeskName } from "../ticket/DeskName";
import { afterBackSteps } from "../../app/backEntry";
import type { Ticket } from "../../lib/api";
import { BulbIcon } from "../../components/icons";
import { ChipPopover } from "../board/ChipPopover";
import { CheckAll, useCheckAll } from "./CheckAll";
import { IdeaRow } from "./IdeaRow";
import { IDEAS_TITLE, IDEAS_WHY, ideasChipText, openIdeas } from "./ideasText";

/**
 * The card's "N ideas" chip: a click lists the open ideas, each with Check and do it here, Make a ticket and Dismiss,
 * and Check all above them when 2 or more are open. Keep unconfirmed marks reachable after reload.
 */
type Props = {
  slug?: string;
  ticket: Pick<Ticket, "id" | "ideas" | "ideaCards">;
  disabled?: boolean;
  onOpenTicket?: (id: string) => void;
  onError?: (msg: string) => void;
};

export function IdeasChip(props: Props) {
  return <Content key={JSON.stringify([props.slug, props.ticket.id])} {...props} />;
}

function Content({ slug, ticket, disabled, onOpenTicket, onError }: Props) {
  const { who } = useDeskName();
  const open = openIdeas(ticket);
  const check = useCheckAll(slug ?? "", ticket.id, open);
  const verify = ticket.ideas?.filter(i => {
    const card = ticket.ideaCards?.[i.id];
    return card?.state === "doing" && !check.confirmed(i.id, card);
  }) ?? [];
  if (!slug || (!verify.length && !open.length && !check.busy && !check.result)) return null;
  const label = open.length ? ideasChipText(open.length) : "Idea results";
  const verifyLabel = open.length ? `${label} · Verify ${verify.length}` : "Verify ideas";
  return (
    <ChipPopover chipClass="same-files ideas" chipTitle={`Changes ${who} left alone because this ticket didn't ask for them. Click to see them.`}
      chip={<><BulbIcon size={12} />{check.busy ? "Sending…" : verify.length ? verifyLabel : label}</>}
      label={IDEAS_TITLE} disabled={disabled} focus={check.result ? ".idea-check-all:not(.idea-verify)" : open.length ? ".idea .btn.primary" : ".idea-verify"}>
      {(close) => (
        <>
          <h3>{IDEAS_TITLE}</h3>
          {!!open.length && <p className="sf-why">{IDEAS_WHY}</p>}
          {!!verify.length && !check.busy && (
            <div className="idea-why">
              Delivery unconfirmed for {verify.map(i => i.title).join(", ")}. Check the ticket chat before taking action.
              {onOpenTicket && <button type="button" className="btn small idea-check-all idea-verify"
                onClick={() => { close(); afterBackSteps(() => onOpenTicket(ticket.id)); }}>Open ticket chat</button>}
            </div>
          )}
          <CheckAll check={check} onDone={close} />
          <ul className="idea-list">
            {open.map((i) => (
              <IdeaRow key={i.id} slug={slug} ticketId={ticket.id} idea={i} onCheck={check.single} boxBusy={check.busy} onError={onError}
                onOpenTicket={onOpenTicket && ((id) => { close(); afterBackSteps(() => onOpenTicket(id)); })} />
            ))}
          </ul>
        </>
      )}
    </ChipPopover>
  );
}
