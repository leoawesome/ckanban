import { useCallback, useEffect, useMemo, type ReactNode } from "react";
import { api, type SessionEntry, type Ticket } from "../../lib/api";
import type { Lead, LeadRow } from "../board/SnippetPicker";
import { JoinedPill, OwnerMessage, PersonTurn } from "./PersonMessage";
import { PersonFace } from "./PersonFace";
import { entryMessages, needsOlder, shareRows, type ShareRow } from "./shareRows";
import { addressee } from "./shareText";
import { useShareOf } from "./store";
import { useMessageList, useShareActions } from "./useShareActions";

const NO_ROWS: ShareRow[] = [];

/**
 * People in the ticket's chat on the user's side: their messages between the entries, and in place of an entry that
 * passed them on. A ticket that was never shared asks for nothing: `ticket.shared` is
 * missing and no entry carries people's messages (the board forgets an ended share after a day, the chat doesn't).
 */
export function useShareChat(slug: string, ticket: Pick<Ticket, "id" | "shared">, entries: readonly SessionEntry[], ai: string) {
  const share = useShareOf(slug, ticket.id);
  const passedOn = useMemo(() => entries.some((e) => !!e.share?.ids.length), [entries]);
  const on = !!share || ticket.shared !== undefined || passedOn;
  const list = useMessageList(on ? `${slug}/${ticket.id}` : null, useCallback((before?: string | null) => api.shareMessages(slug, ticket.id, before), [slug, ticket.id]),
    (e) => e.profile === slug && e.ticketId === ticket.id);
  const act = useShareActions(slug, ticket.id, ai);
  const actions = share || ticket.shared !== undefined ? act : null;
  const { messages, older } = list;
  const lacking = on && !!older && needsOlder(messages, entries);
  useEffect(() => { if (lacking) older?.(); }, [lacking, older]);
  const people = share?.people ?? [];
  const rows = useMemo(() => (on ? shareRows(messages, entries, share?.people, share?.ask) : NO_ROWS), [on, messages, entries, share]);
  const row = (r: ShareRow) => r.kind === "joined"
    ? <JoinedPill key={`joined-${r.id}`} name={r.name} let={r.let} at={r.at} />
    : <OwnerMessage key={r.m.id} m={r.m} all={r.all} ai={ai} actions={actions} />;
  /** An entry that holds people's messages: those. Not here (yet): its text, as plain as theirs. */
  const entry = (e: SessionEntry): ReactNode => entryMessages(e, messages)?.map((m) => <OwnerMessage key={m.id} m={m} ai={ai} actions={actions} />)
    ?? <PersonTurn from={{ name: "Shared message", color: 5 }} at={e.at} text={e.text} files={[]} />;
  /** People before the teammates in the "@" list. */
  const lead = (of: Lead): Lead => !people.length ? of : {
    ...of,
    rows: (q) => [...people.filter((p) => p.name.toLowerCase().startsWith(q.toLowerCase())).map((p): LeadRow => ({
      key: `person-${p.id}`, group: "In this ticket", title: `@${p.name}`, sub: `Only ${p.name} reads it`, insert: `@${p.name} `,
      face: <span className="guest-item-face"><PersonFace name={p.name} color={p.color} size={32} /></span>,
    })), ...of.rows(q)],
  };
  return { people, rows, row, entry, lead, to: (text: string) => addressee(text, people), loaded: !on || list.loaded };
}
