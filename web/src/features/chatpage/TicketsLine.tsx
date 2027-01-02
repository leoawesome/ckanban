import { ChevronRightIcon, TicketIcon } from "../../components/icons";
import { createContext, useContext, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { afterBackSteps } from "../../app/backEntry";
import { Modal } from "../../components/Modal";
import type { PageQuestion, PageTicket } from "../../lib/api";
import { listTitle, startedElsewhere, type HomeView } from "./homeView";
import { TicketList } from "./TicketList";
import { countGroups, needsText, pausedItself } from "./ticketWords";
import type { AllTickets } from "./useAllTickets";
import type { TicketToOpen } from "./place";
import { asking, useQuestionList } from "./useQuestions";

const PhoneTickets = createContext<{ needs: number; summary: string; open: () => void } | null>(null);

export function NeedsPill() {
  const tickets = useContext(PhoneTickets);
  if (!tickets?.needs) return null;
  return (
    <div className="waiting-wrap chatp-waiting">
      <button type="button" className="waiting-btn" aria-haspopup="dialog" onClick={tickets.open}>{needsText(tickets.needs)}</button>
    </div>
  );
}

export function AllTicketsRow({ close }: { close: () => void }) {
  const tickets = useContext(PhoneTickets);
  if (!tickets) return null;
  return (
    <button type="button" className="tp-ln chatp-tickets" aria-haspopup="dialog" onClick={() => { close(); afterBackSteps(tickets.open); }}>
      <TicketIcon size={20} aria-hidden />
      <span className="tp-ln-n"><b>All tickets</b> <small>{tickets.summary}</small></span>
      <ChevronRightIcon size={16} aria-hidden />
    </button>
  );
}

/** Both phone buttons open the same sheet. A ticket opened here returns to the same place. */
export function TicketsLine({ phone, all, view, covered, onOpen, children }: {
  phone: boolean;
  children: ReactNode;
  all: AllTickets;
  /** The open teammate has a home board: the sheet starts with its own list. The button counts every board. */
  view?: HomeView | null;
  /** A ticket is open over the page. */
  covered: boolean;
  onOpen: (t: TicketToOpen) => void;
}) {
  const [open, setOpen] = useState(false);
  const list = useRef<HTMLDivElement>(null);
  /** The window scrolls, not the list in it (`.modal` on a phone). */
  const scroller = () => list.current?.closest<HTMLElement>(".modal");
  /** Where the sheet stood when a ticket was opened from it; null: the ticket comes from the chat. */
  const back = useRef<number | null>(null);
  const wasCovered = useRef(covered);
  useEffect(() => {
    if (!phone) {
      back.current = null;
      setOpen(false);
    }
    const closed = wasCovered.current && !covered;
    wasCovered.current = covered;
    if (closed && back.current !== null) afterBackSteps(() => setOpen(true));
  }, [covered, phone]);
  useLayoutEffect(() => {
    const el = scroller();
    if (!open || !el) return;
    if (back.current !== null) el.scrollTop = back.current;
    back.current = null;
  }, [open]);
  const questions = useQuestionList();
  // Keep the same provider around the draft when a phone turns sideways with the camera open.
  if (!phone) return <PhoneTickets.Provider value={null}>{children}</PhoneTickets.Provider>;
  const n = countGroups(all.tickets ?? []), asked = asking(questions.list).length;
  n.needs += asked;
  n.snoozed += questions.list.length - asked;
  // The sheet's Back step goes first here too. The user stays in the chat then: the sheet doesn't come back.
  const show = (q: PageQuestion) => { back.current = null; setOpen(false); afterBackSteps(() => questions.show(q)); };
  const parts = [
    n.needs && needsText(n.needs),
    n.check && `${n.check} to check`,
    n.working && `${n.working} working`,
  ].filter(Boolean);
  if (!parts.length && all.tickets?.some(pausedItself)) parts.push("Paused");
  if (!parts.length && n.waiting) parts.push(`${n.waiting} waiting`);
  if (!parts.length && n.snoozed) parts.push(`${n.snoozed} snoozed`);
  return (
    <PhoneTickets.Provider value={{ needs: n.needs, summary: parts.join(", "), open: () => setOpen(true) }}>
      {children}
      {open && (
        <Modal title={listTitle(view)} subtitle={view && !view.all ? startedElsewhere(all.tickets, view) : "Every board"} onClose={() => setOpen(false)} focusDialog className="chatp-sheet">
          {/* The sheet's Back step goes first, so the ticket opens over the chat. */}
          <div ref={list}><TicketList all={all} view={view} onShow={show} onOpen={(t, asked) => { back.current = scroller()?.scrollTop ?? 0; setOpen(false); afterBackSteps(() => onOpen({ board: t.board, id: t.id, asked })); }} /></div>
        </Modal>
      )}
    </PhoneTickets.Provider>
  );
}
