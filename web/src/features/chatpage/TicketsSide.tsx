import { useContext, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { afterBackSteps } from "../../app/backEntry";
import { ChevronLeftIcon, MaximizeIcon } from "../../components/icons";
import type { PageTicket } from "../../lib/api";
import type { ChatPlace } from "./place";
import { TicketFrame, type FrameHandle } from "./TicketFrame";
import { TicketList } from "./TicketList";
import { MatesContext, openWho } from "./ticketWords";
import { keyOf, type AllTickets } from "./useAllTickets";

/**
 * The right side on a computer: all tickets of every board, which a click turns into the ticket. The browser's Back is
 * the page's (ChatPage.tsx): it takes `ticket` away, and unsaved edits still ask, because the frame then keeps it.
 */
export function TicketsSide({ all, ticket, away, onOpen, onBack, onFullSize }: {
  all: AllTickets;
  ticket: ChatPlace["ticket"];
  /** A narrow page shows the teammates in its place. It stays there, hidden: a ticket keeps what is typed in it. */
  away?: boolean;
  onOpen: (t: Pick<PageTicket, "board" | "id">) => void;
  /** Back to the list. */
  onBack: () => void;
  onFullSize: (board: string, id: string) => void;
}) {
  const side = useRef<HTMLElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const mates = useContext(MatesContext);
  const frame = useRef<FrameHandle | null>(null);
  /** The ticket opened with Answer; the frame puts the keyboard in its form. */
  const [answer, setAnswer] = useState<string | null>(null);
  // The frame loads with the first ticket and stays, also behind the list.
  const [framed, setFramed] = useState(false);
  if (ticket && !framed) setFramed(true);
  const last = useRef(ticket);
  /** The keyboard was in the ticket when it closed: it goes to its row. */
  const keys = useRef(false);
  /** "Open full size" while the ticket asks about its unsaved edits: the ticket to open once it closed. */
  const fullNext = useRef<ChatPlace["ticket"]>(null);
  const leave = (full: ChatPlace["ticket"] = null) => {
    fullNext.current = full;
    if (frame.current?.dirty) return frame.current.close();
    onBack();
  };

  const open = !!ticket;
  const wasOpen = useRef(open);
  // Read while the ticket is still there, before it hides.
  if (wasOpen.current && !open) {
    const el = document.activeElement;
    keys.current ||= !!el && !!side.current?.contains(el) && !list.current?.contains(el);
  }
  useLayoutEffect(() => {
    if (ticket) last.current = ticket;
    if (wasOpen.current === open) return;
    wasOpen.current = open;
    if (open) return;
    setAnswer(null);
    if (!keys.current || !last.current) return;
    keys.current = false;
    const key = keyOf(last.current);
    const row = [...(list.current?.querySelectorAll<HTMLElement>(".chatp-go") ?? [])].find((el) => el.dataset.ticket === key);
    (row ?? list.current)?.focus({ preventScroll: true });
    row?.scrollIntoView({ block: "nearest" });
  }, [open, ticket]);
  // A click in the chat opens another ticket: that isn't Answer any more, nor what full size was asked for.
  useEffect(() => { fullNext.current = null; if (ticket) setAnswer((a) => (a === keyOf(ticket) ? a : null)); }, [ticket?.board, ticket?.id]);

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== "Escape" || !ticket || e.defaultPrevented) return;
    e.preventDefault();
    e.stopPropagation();
    leave();
  };
  const openFull = ({ board, id }: NonNullable<ChatPlace["ticket"]>) => afterBackSteps(() => onFullSize(board, id));
  const closed = () => {
    const next = fullNext.current;
    fullNext.current = null;
    onBack();
    if (next) openFull(next);
  };
  const full = () => {
    if (!ticket) return;
    // The ticket isn't open twice, with two copies of what is typed in it: with unsaved edits it asks, and closes first.
    if (frame.current?.dirty) return leave(ticket);
    leave();
    openFull(ticket);
  };
  const shows = ticket ?? last.current;
  const who = openWho(shows ? all.tickets?.find((t) => keyOf(t) === keyOf(shows)) : undefined, mates);
  return (
    <aside className="chatp-side" aria-label={open ? "Ticket" : "All tickets"} hidden={away} ref={side}>
      {/* Hidden, not taken away: the list keeps its scroll place and the frame its page. */}
      <div className="chatp-all" data-off={open || undefined} ref={list} tabIndex={-1}>
        <header className="chatp-head"><h2>All tickets</h2></header>
        <div className="chatp-scroll">
          <TicketList all={all} onOpen={(t, wantsAnswer) => { setAnswer(wantsAnswer ? keyOf(t) : null); keys.current = false; onOpen(t); }} />
        </div>
      </div>
      {framed && (ticket || last.current) && (
        <div className="chatp-ticket" data-off={!open || undefined} onKeyDown={onKeyDown}>
          <div className="chatp-bar">
            <button type="button" className="btn ghost icon-label" onClick={() => { keys.current = true; leave(); }}><ChevronLeftIcon size={14} /> All tickets</button>
            {who && <small>with <b>{who.name}</b>{who.model && ` · ${who.model}`}</small>}
            <button type="button" className="icon-btn" aria-label="Open full size" title="Open full size" onClick={full}><MaximizeIcon size={16} /></button>
          </div>
          <TicketFrame ticket={ticket} answer={answer} handle={frame} onShows={onOpen} onClosed={closed} onStays={() => { fullNext.current = null; }} />
        </div>
      )}
    </aside>
  );
}
