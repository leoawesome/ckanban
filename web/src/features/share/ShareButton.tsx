import { LinkIcon, UserPlusIcon } from "../../components/icons";
import type { Ticket } from "../../lib/api";
import { PersonStack } from "./PersonFace";
import { nameList, shortList } from "./shareText";
import { openShare, useShareOf, useShares } from "./store";

type Shared = Pick<Ticket, "id" | "status" | "tool">;

/**
 * Sharing as the ticket's own top bar shows it: the button on a computer, a row of ⋯ on a phone (`TicketMenu`). Null on
 * a Done ticket that isn't shared (Done ends sharing) and on a task: sharing its main ticket shares it too.
 */
export function useTicketShare(slug: string, ticket: Shared, ai: string) {
  const { known } = useShares();
  const share = useShareOf(slug, ticket.id);
  if (!known || ticket.tool || (ticket.status === "done" && !share)) return null;
  const people = share?.people ?? [];
  const names = people.map((p) => p.name);
  return {
    on: !!share,
    people,
    /** Who is in, "Link" while nobody is. */
    who: names.length ? shortList(names) : "Link",
    label: share ? `Shared${names.length ? ` with ${nameList(names)}` : ""}. Open people and link` : "Share this ticket by link",
    open: () => openShare(slug, ticket.id, ai),
  };
}

/** Share at the top of a ticket on a computer; while it is shared, who is in. */
export function ShareButton({ slug, ticket, ai }: { slug: string; ticket: Shared; ai: string }) {
  const share = useTicketShare(slug, ticket, ai);
  if (!share) return null;
  const { on, people, who, label, open } = share;
  if (!on) return <button type="button" className="btn share-btn" title={label} onClick={open}><UserPlusIcon size={14} aria-hidden /> Share</button>;
  return (
    <button type="button" className="share-with share-btn" aria-label={label} onClick={open}>
      {people.length ? <PersonStack people={people} size={24} /> : <LinkIcon size={14} aria-hidden />}{people.length ? `With ${who}` : who}
    </button>
  );
}
