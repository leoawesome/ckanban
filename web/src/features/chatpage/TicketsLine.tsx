import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { afterBackSteps } from "../../app/backEntry";
import { Modal } from "../../components/Modal";
import type { PageQuestion, PageTicket } from "../../lib/api";
import { listTitle, startedElsewhere, type HomeView } from "./homeView";
import { TicketList } from "./TicketList";
import { countGroups, needsText, pausedItself } from "./ticketWords";
import type { AllTickets } from "./useAllTickets";
import type { TicketToOpen } from "./place";
import { asking, useQuestionList } from "./useQuestions";

/**
 * Phones: what matters most of all tickets ("1 needs you") in the row on top; a tap opens the list as a sheet. A ticket
 * opened from the sheet returns to it, at the same place.
 */
export function TicketsLine({ all, view, covered, onOpen }: {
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
    const closed = wasCovered.current && !covered;
    wasCovered.current = covered;
    if (closed && back.current !== null) afterBackSteps(() => setOpen(true));
  }, [covered]);
  useLayoutEffect(() => {
    const el = scroller();
    if (!open || !el) return;
    if (back.current !== null) el.scrollTop = back.current;
    back.current = null;
  }, [open]);
  const questions = useQuestionList(), n = countGroups(all.tickets ?? []), asked = asking(questions.list).length;
  n.needs += asked;
  n.snoozed += questions.list.length - asked;
  // The sheet's Back step goes first here too. The user stays in the chat then: the sheet doesn't come back.
  const show = (q: PageQuestion) => { back.current = null; setOpen(false); afterBackSteps(() => questions.show(q)); };
  const parts = [
    { id: "needs", n: n.needs, text: needsText(n.needs) },
    { id: "check", n: n.check, text: `${n.check} to check` },
    { id: "working", n: n.working, text: `${n.working} working` },
  ].filter((p) => p.n);
  // Nothing else is open: without this the paused ones couldn't be reached. They have no count.
  if (!parts.length && all.tickets?.some(pausedItself)) parts.push({ id: "paused", n: 0, text: "Paused" });
  // Nor could the ones that wait for their next check or are snoozed, when they are all there is.
  if (!parts.length && n.waiting) parts.push({ id: "waiting", n: n.waiting, text: `${n.waiting} waiting` });
  if (!parts.length && n.snoozed) parts.push({ id: "snoozed", n: n.snoozed, text: `${n.snoozed} snoozed` });
  return (
    <>
      {parts.length > 0 && (
        <button type="button" className="chatp-line" aria-haspopup="dialog" onClick={() => setOpen(true)}>
          <span className="sr-only">All tickets: </span>
          <span className={`is-${parts[0].id}`}><i aria-hidden />{parts[0].text}</span>
          {parts.slice(1).map((p) => <span key={p.id} className="sr-only">, {p.text}</span>)}
        </button>
      )}
      {open && (
        <Modal title={listTitle(view)} subtitle={view && !view.all ? startedElsewhere(all.tickets, view) : "Every board"} onClose={() => setOpen(false)} focusDialog className="chatp-sheet">
          {/* The sheet's Back step goes first, so the ticket opens over the chat. */}
          <div ref={list}><TicketList all={all} view={view} onShow={show} onOpen={(t, asked) => { back.current = scroller()?.scrollTop ?? 0; setOpen(false); afterBackSteps(() => onOpen({ board: t.board, id: t.id, asked })); }} /></div>
        </Modal>
      )}
    </>
  );
}
