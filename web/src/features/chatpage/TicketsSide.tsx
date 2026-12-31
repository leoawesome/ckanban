import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { useBackEntry } from "../../app/backEntry";
import { FULL_ATTR, type FrameOver } from "../../app/ticketFrame";
import { ChevronLeftIcon, MaximizeIcon, RestoreIcon } from "../../components/icons";
import type { PageTicket } from "../../lib/api";
import { useLayer } from "../../lib/layers";
import { quietOutside } from "../../lib/quietOutside";
import type { ChatPlace } from "./place";
import { TicketFrame, type FrameHandle } from "./TicketFrame";
import { listTitle, startedElsewhere, type HomeView } from "./homeView";
import { TicketList } from "./TicketList";
import { keyOf, type AllTickets } from "./useAllTickets";
import type { TicketToOpen } from "./place";

/** The rows of the list. */
const rowsIn = (list: HTMLElement | null) => [...(list?.querySelectorAll<HTMLElement>(".chatp-go") ?? [])];
/** Where a ticket's row stands: its tile, and its place among all rows (-1: it has none). */
const placeOf = (list: HTMLElement | null, key: string) => {
  const rows = rowsIn(list), at = rows.findIndex((el) => el.dataset.ticket === key);
  return { at, tile: rows[at]?.closest(".chatp-tile")?.className };
};

/** A phone on its side: beside the chat a ticket would have no room between its head and its message box. */
const isLow = () => window.matchMedia("(max-height: 480px)").matches;

/**
 * The right side on a computer: the tickets of the open teammate or of every board (`view`), which a click turns into the ticket. The browser's Back is
 * the page's (ChatPage.tsx): it takes `ticket` away, and unsaved edits still ask, because the frame then keeps it.
 */
export function TicketsSide({ all, view, ticket, asked, away, onOpen, onBack }: {
  all: AllTickets;
  /** The open teammate has a home board. */
  view?: HomeView | null;
  ticket: ChatPlace["ticket"];
  /** A ticket the chat opened with its Answer; a new object for each press. */
  asked?: { key: string } | null;
  /** A narrow page shows the teammates in its place. It stays there, hidden: a ticket keeps what is typed in it. */
  away?: boolean;
  onOpen: (t: TicketToOpen) => void;
  /** Back to the list. */
  onBack: () => void;
}) {
  const side = useRef<HTMLElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const frame = useRef<FrameHandle | null>(null);
  /** The ticket opened with Answer; the frame puts the keyboard in its form. */
  const [answer, setAnswer] = useState<string | null>(null);
  // The frame loads with the first ticket and stays, also behind the list.
  const [framed, setFramed] = useState(false);
  if (ticket && !framed) setFramed(true);
  const last = useRef(ticket);
  /** Where its row stood when it opened. After an answer the row is in another tile. */
  const stood = useRef<ReturnType<typeof placeOf>>({ at: -1, tile: undefined });
  /** The row that got the keyboard back. The list may hear of the answer only now, and then this row goes to another tile. */
  const held = useRef<HTMLElement | null>(null);
  /** The keyboard was in the ticket when it closed: it goes to its row. */
  const keys = useRef(false);
  /** The ticket has the whole window: the same frame, only larger. */
  const [full, setFull] = useState(false);
  /** What lies over the ticket. One opened beside the chat brought the whole window along (`lent`) and gives it back. */
  const [over, setOver] = useState<FrameOver | null>(null);
  const lent = useRef(false);
  /** Opened in a low window: it has the whole window until it closes. Decided once, since a tablet's keyboard makes the window low too. */
  const [whole, setWhole] = useState(() => !!ticket && isLow());
  /** The ticket's own header has ‹ and full screen. Until it is there, and when it never comes, the bar here has them. */
  const [head, setHead] = useState(false);
  const small = () => { lent.current = false; setFull(false); };
  const onOver = (what: FrameOver | null) => {
    setOver(what);
    if (what && !full) { lent.current = true; setFull(true); }
    else if (!what && lent.current) small();
  };
  const leave = () => {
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
    if (ticket) {
      if (!wasOpen.current || !last.current || keyOf(ticket) !== keyOf(last.current)) stood.current = placeOf(list.current, keyOf(ticket));
      last.current = ticket;
    }
    if (wasOpen.current === open) return;
    wasOpen.current = open;
    setWhole(open && isLow());
    if (open) return;
    setAnswer(null);
    small();
    if (!keys.current || !last.current) return;
    keys.current = false;
    const key = keyOf(last.current);
    const rows = rowsIn(list.current), now = placeOf(list.current, key), { at, tile } = stood.current;
    // It moved to another tile: the list stays where it was, and the keyboard is on the row that took its place.
    const moved = now.tile !== tile;
    const row = rows[moved ? at : now.at];
    (row ?? list.current)?.focus({ preventScroll: true });
    held.current = moved ? null : row ?? null;
    if (!moved) row?.scrollIntoView({ block: "nearest" });
  }, [open, ticket]);
  useLayoutEffect(() => {
    const row = held.current;
    if (!row || row === document.activeElement) return;
    held.current = null;
    if (!row.isConnected && document.activeElement === document.body) (rowsIn(list.current)[stood.current.at] ?? list.current)?.focus({ preventScroll: true });
  }, [all.tickets]);
  useEffect(() => { if (asked) setAnswer(asked.key); }, [asked]);
  // A click in the chat opens another ticket: that isn't Answer any more.
  useEffect(() => { if (ticket) setAnswer((a) => (a === keyOf(ticket) ? a : null)); }, [ticket?.board, ticket?.id]);

  // Another teammate has another list: where the row stood in the last one says nothing.
  const whose = view?.bot ?? "";
  const lastWhose = useRef(whose);
  useLayoutEffect(() => {
    if (lastWhose.current === whose) return;
    lastWhose.current = whose;
    if (last.current) stood.current = placeOf(list.current, keyOf(last.current));
  }, [whose]);

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== "Escape" || !ticket || e.defaultPrevented) return;
    e.preventDefault();
    e.stopPropagation();
    leave();
  };
  // Esc and Back: first what lies over the ticket, then the whole window, and only then the ticket itself.
  const big = open && (full || whole);
  const shrink = () => (over ? frame.current?.esc() : whole ? leave() : small());
  useLayer(shrink, { active: big, underSearch: true });
  // Without `full` the page's own step back closes the ticket (ChatPage.tsx).
  useBackEntry(full && open, shrink, { keep: true });
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => (big && box.current ? quietOutside(box.current) : undefined), [big]);
  const title = listTitle(view), under = startedElsewhere(all.tickets, view);
  const back = () => { if (big && !whole) return small(); keys.current = true; leave(); };
  // An open file covers the ticket's header and has its own way back on its line; the bar then only makes it small.
  const overFile = big && over === "file";
  const around = { back: big ? "Chat" : title, full: big, only: whole, bar: overFile };
  return (
    <aside className="chatp-side" aria-label={open ? "Ticket" : title} hidden={away} ref={side}>
      {/* Hidden, not taken away: the list keeps its scroll place and the frame its page. */}
      <div className="chatp-all" data-off={open || undefined} ref={list} tabIndex={-1}>
        <header className="chatp-head"><h2>{title}{under && <small>{under}</small>}</h2></header>
        {/* A list of its own for each teammate with a home board: from the top, folded. */}
        <div className="chatp-scroll" key={whose}>
          <TicketList all={all} view={view} onOpen={(t, wantsAnswer) => { setAnswer(wantsAnswer ? keyOf(t) : null); keys.current = false; onOpen(t); }} />
        </div>
      </div>
      {framed && (ticket || last.current) && (
        <div className="chatp-ticket" data-off={!open || undefined} {...{ [FULL_ATTR]: big || undefined }} data-over={(big && over) || undefined} onKeyDown={onKeyDown} ref={box}>
          {(!head || overFile) && <div className={`chatp-bar${overFile ? " over-file" : ""}`}>
            {!(big && over) && <button type="button" className="btn ghost head-back" onClick={back}><ChevronLeftIcon size={16} /> <span>{around.back}</span></button>}
            {!whole && <button type="button" className="icon-btn" aria-label={big ? "Back beside the chat" : "Full screen"} title={big ? "Back beside the chat (Esc)" : "Full screen"}
              onClick={() => (big ? small() : setFull(true))}>{big ? <RestoreIcon size={16} /> : <MaximizeIcon size={16} />}</button>}
          </div>}
          <TicketFrame ticket={ticket} answer={answer} around={around} handle={frame} onHead={setHead} onBack={back} onFull={() => setFull(true)} onShows={onOpen} onClosed={onBack} onSmall={(going) => (whole && !going ? leave() : small())} onOver={onOver} />
        </div>
      )}
    </aside>
  );
}
