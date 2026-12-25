import { LinkIcon, UserPlusIcon } from "../../components/icons";
import type { Ticket } from "../../lib/api";
import { PersonStack } from "./PersonFace";
import { nameList, shortList } from "./shareText";
import { openShare, useShareOf, useShares } from "./store";

/**
 * Share at the top of a ticket; while it is shared, who is in. Not on a Done ticket (Done ends sharing) and not on a
 * task: sharing its main ticket shares it too.
 */
export function ShareButton({ slug, ticket, ai, phone }: { slug: string; ticket: Pick<Ticket, "id" | "status" | "tool">; ai: string; phone: boolean }) {
  const { known } = useShares();
  const share = useShareOf(slug, ticket.id);
  if (!known || ticket.tool || (ticket.status === "done" && !share)) return null;
  const open = () => openShare(slug, ticket.id, ai);
  if (!share) {
    return phone
      ? <button type="button" className="icon-btn share-btn" aria-label="Share this ticket" onClick={open}><UserPlusIcon size={20} aria-hidden /></button>
      : <button type="button" className="btn share-btn" title="Share this ticket by link" onClick={open}><UserPlusIcon size={14} aria-hidden /> Share</button>;
  }
  const names = share.people.map((p) => p.name);
  const label = `Shared${names.length ? ` with ${nameList(names)}` : ""}. Open people and link`;
  const mark = names.length ? <PersonStack people={share.people} size={24} /> : <LinkIcon size={phone ? 20 : 14} aria-hidden />;
  return phone
    ? <button type="button" className="icon-btn share-btn" aria-label={label} onClick={open}>{mark}</button>
    : <button type="button" className="share-with share-btn" aria-label={label} onClick={open}>{mark}{names.length ? `With ${shortList(names)}` : "Link"}</button>;
}
