import { useState } from "react";
import { afterBackSteps } from "../../app/backEntry";
import { Modal } from "../../components/Modal";
import type { PageTicket } from "../../lib/api";
import { TicketList } from "./TicketList";
import { countGroups, needsText } from "./ticketWords";
import type { AllTickets } from "./useAllTickets";

/** Phones: what matters most of all tickets ("1 needs you") in the row on top; a tap opens them all as a sheet. */
export function TicketsLine({ all, onOpen }: { all: AllTickets; onOpen: (t: Pick<PageTicket, "board" | "id">) => void }) {
  const [open, setOpen] = useState(false);
  const n = countGroups(all.tickets ?? []);
  const parts = [
    { id: "needs", n: n.needs, text: needsText(n.needs) },
    { id: "check", n: n.check, text: `${n.check} to check` },
    { id: "working", n: n.working, text: `${n.working} working` },
  ].filter((p) => p.n);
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
        <Modal title="All tickets" subtitle="Every board" onClose={() => setOpen(false)} focusDialog className="chatp-sheet">
          {/* The sheet's Back step goes first, so Back from the ticket returns to the chat. */}
          <TicketList all={all} onOpen={(t) => { setOpen(false); afterBackSteps(() => onOpen(t)); }} />
        </Modal>
      )}
    </>
  );
}
