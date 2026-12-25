import type { Status, Ticket } from "../lib/api";
import { boardColumnOf, menuPick, placeLabel, STATUS_MENU, type Place } from "../features/board/columns";
import { restText } from "../features/ticket/phoneStatus";
import { CheckIcon } from "./icons";
import { Select } from "./Select";

/** The Move to list's hints: Done says where the panel goes next. */
const hintOf = (id: Status, hint: string) => (id === "done" ? "Finished, then on to the next card in this column" : hint);

/**
 * Desktop, in the status line under the ticket's title: the column it sits in, in that column's colour, with ▾. A click
 * opens Move to, every column with its hint and the current one ticked; one click moves the ticket (`onPick` gets the
 * status to save, as the Status picker's). Phones move the ticket in the title's sheet (TicketSheet.tsx).
 */
export function StatusPill({ ticket, onPick, paused, details, disabled }: { details?: boolean; /** A change is on its way. */ disabled?: boolean; ticket: Ticket; paused?: boolean; onPick: (status: Status) => void }) {
  const here = boardColumnOf(ticket);
  const label = paused ? "Paused" : (!details && restText(ticket)) || placeLabel(here);
  const pick = (id: Status) => {
    if (id !== here) onPick(menuPick(ticket, id));
  };
  return (
    <Select<Place> disabled={disabled} className={`status-pill sp-col-${here}`} menuClassName="status-pill-menu" menuMaxHeight={480} ariaLabel={details ? `Change status: ${label}` : paused ? "Paused. Move to" : `Column: ${label}. Move to`} value={here}
      options={STATUS_MENU.map((c) => ({ value: c.id, label: c.label, hint: hintOf(c.id, c.hint) }))} onChange={(id) => pick(id as Status)}
      renderValue={() => details ? <><span>Change status</span><span>{label}</span></> : <><span className="sp-dot" aria-hidden />{label}</>}
      renderOption={(o, selected) => (
        <span className={`sp-opt sp-col-${o.value}${selected ? " current" : ""}`}>
          <span className="sp-dot" aria-hidden />
          <span className="sp-text"><span className="sp-label">{o.label}</span><span className="sp-hint">{o.hint}</span></span>
          <span className="sp-check" aria-hidden>{selected && <CheckIcon size={14} />}</span>
        </span>
      )} />
  );
}
