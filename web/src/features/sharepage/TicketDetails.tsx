import { CheckIcon, ClockIcon } from "../../components/icons";
import { Markdown } from "../chat/Transcript";
import type { SharedTicket } from "./api";
import { columnName } from "./pageText";

/** What the ticket is about: its state, the steps of the work going on, and the brief. part: the feature a task belongs to. */
export function TicketDetails({ ticket, owner, part }: { ticket: SharedTicket; owner: string; part?: string }) {
  const steps = (ticket.runPlan?.items ?? []).filter((s) => s.state !== "dropped");
  const done = steps.filter((s) => s.state === "done").length;
  return (
    <div className="shp-details">
      <h2>{ticket.title}</h2>
      <div className="shp-box shp-status"><b>Status</b><span>{columnName(ticket.status)}</span></div>
      {steps.length > 0 && (
        <details className="shp-steps">
          <summary><b>Current steps</b><span>{done} of {steps.length} done</span></summary>
          <ol>{steps.map((s, i) => <li key={i} className={s.state}>{s.state === "done" ? <CheckIcon size={14} aria-label="Done" /> : <i aria-hidden />}<span>{s.text}</span></li>)}</ol>
        </details>
      )}
      <h3 className="shp-brief">Brief</h3>
      {ticket.body?.trim() ? <Markdown text={ticket.body} /> : <p className="muted">No brief written.</p>}
      <p className="shp-until"><ClockIcon size={16} aria-hidden /> <span>{part ? <>Part of “{part}”.</> : <>{owner} shares this ticket until it is done.</>}</span></p>
    </div>
  );
}
