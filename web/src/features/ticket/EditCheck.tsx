import { useState } from "react";
import { api, type Ticket } from "../../lib/api";
import { askMessage, editBoxTitle, editChip, outsideCount, unchangedCount } from "./editCheckText";

/** The card's quiet chip: "N changed outside Claude's edits"; nothing when the run's edits match its changes. */
export function EditCheckChip({ ticket }: { ticket: Pick<Ticket, "editCheck"> }) {
  const text = editChip(ticket.editCheck);
  if (!text) return null;
  return (
    <span className="badge edit-check" title="These files changed, but not through Claude's own edits, so the summary may not mention them. Open the ticket to see them.">
      <span className="same-files-mark edit-check-mark" aria-hidden>i</span>{text}
    </span>
  );
}

/**
 * The note in the ticket's details: files changed outside Claude's edits, and files it edited that show no change,
 * with "Open Changes" (the Changes tab at the first file it lists) and "Ask Claude about these" (a chat message).
 */
export function EditCheckBox({ slug, ticket, canSee, onSee, onAsked, onError }: {
  slug: string;
  ticket: Ticket;
  /** The Changes tab lists this file. */
  canSee: (file: string) => boolean;
  onSee: (file: string) => void;
  onAsked: () => void;
  onError: (msg: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const check = ticket.editCheck;
  if (!check || outsideCount(check) + unchangedCount(check) === 0) return null;
  const seeable = check.outside.find(canSee);
  const ask = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await api.chat(slug, ticket.id, askMessage(check));
      onAsked();
    } catch (e: any) {
      onError(`Not sent: ${e.message}`);
    } finally {
      setBusy(false);
    }
  };
  const title = editBoxTitle(check);
  return (
    <section className="edit-check-box" role="status" aria-label={title}>
      <h4><span className="same-files-mark edit-check-mark" aria-hidden>i</span>{title}</h4>
      {outsideCount(check) > 0 && (
        <>
          <p>These changed through commands Claude ran, not through its own edits, so the summary may not mention them. Worth a look before you approve.</p>
          <ul>
            {check.outside.map((f) => <li key={f}><code>{f}</code></li>)}
            {check.moreOutside > 0 && <li className="edit-check-why">and {check.moreOutside} more</li>}
          </ul>
        </>
      )}
      {unchangedCount(check) > 0 && (
        <>
          {outsideCount(check) > 0 && <div className="edit-check-sub">Edited, but no change left ({unchangedCount(check)})</div>}
          <ul>
            {check.unchanged.map((f) => <li key={f}><code>{f}</code> <span className="edit-check-why">Claude edited it, then it ended up as before</span></li>)}
            {check.moreUnchanged > 0 && <li className="edit-check-why">and {check.moreUnchanged} more</li>}
          </ul>
        </>
      )}
      <div className="edit-check-actions">
        {seeable && <button type="button" className="btn primary" onClick={() => onSee(seeable)}>Open Changes</button>}
        <button type="button" className="btn" disabled={busy} onClick={ask}
          title="Sends Claude a message in this ticket's chat asking what changed these files; it changes nothing">
          {busy ? "Sending…" : "Ask Claude about these"}
        </button>
      </div>
    </section>
  );
}
