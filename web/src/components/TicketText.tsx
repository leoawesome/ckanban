import { Fragment, useContext, useEffect, useMemo, useState, type MouseEvent } from "react";
import { hashFor } from "../app/hash";
import { ticketIdMatches, titleNearby } from "../features/board/ticketLinks";
import { ticketLinkLabel } from "../features/chat/ticketChips";
import { TicketLinkContext, type TicketHit } from "../lib/ticketLinkContext";

/**
 * Plain text (a board note in a chat, a note the user added) whose ticket ids link to their ticket, followed by the
 * ticket's title, the same way Markdown shows them (ticketChips.ts). Unknown ids stay plain.
 */
export function TicketText({ text }: { text: string }) {
  const tickets = useContext(TicketLinkContext);
  const matches = useMemo(() => (tickets ? ticketIdMatches(text) : []), [text, tickets]);
  const ids = useMemo(() => [...new Set(matches.map((m) => m.id))], [matches]);
  const [found, setFound] = useState(() => tickets?.known(ids) ?? new Map<string, TicketHit>());
  useEffect(() => {
    if (!tickets || !ids.length) return;
    let live = true;
    void tickets.find(ids).then((m) => { if (live && m.size) setFound(m); });
    return () => { live = false; };
  }, [tickets, ids.join(" ")]);
  if (!tickets || !matches.length) return <>{text}</>;
  const board = tickets.board;
  const open = (e: MouseEvent, id: string, hit: TicketHit) => {
    e.stopPropagation();
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
    e.preventDefault();
    tickets.open(id, hit.board);
  };
  let last = 0;
  const parts = matches.map((m, i) => {
    const before = text.slice(last, m.at);
    last = m.at + m.id.length;
    const hit = found.get(m.id);
    if (!hit) return <Fragment key={i}>{before}<span className="tk-id">{m.id}</span></Fragment>;
    const showTitle = !titleNearby(text.slice(0, m.at), text.slice(last), hit.title);
    return (
      <Fragment key={i}>
        {before}
        <a className="tk-id tk-link" href={hashFor(hit.board, m.id)} title={ticketLinkLabel(hit, board)} onClick={(e) => open(e, m.id, hit)}>{m.id}</a>
        {showTitle && <span className="tk-meta"> {hit.board !== board && <><span className="tk-board">{hit.boardName}</span> </>}({hit.title})</span>}
      </Fragment>
    );
  });
  return <>{parts}{text.slice(last)}</>;
}
