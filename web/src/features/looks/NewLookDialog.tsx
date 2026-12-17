// New look and "Ask Claude to change it" (mockup i-looks.html): describe the look in your own words, and a small job
// starts on this board whose text tells Claude to read the looks guide, write the look into its outputs folder and
// install it with `install_look` (lookTicket.ts). A Modal: centred on a computer, a bottom sheet on a phone.
import { useState, type FormEvent } from "react";
import { Modal, ModalCancel } from "../../components/Modal";
import { FormError } from "../../components/formParts";
import { api, type Ticket } from "../../lib/api";
import { LOOK_TAG, lookTicketBody, lookTicketTitle, type LookTicketInput } from "./lookTicket";
import { keepLookTicket } from "./lookTicketsKept";

const EXAMPLES = ["A pixel-art office", "A space station crew", "A garden where features grow"];

/** Starts a look ticket: made in Backlog, then started as a small job (one session, no tasks). This browser keeps it
 *  (lookTicketsKept.ts), so the Looks list shows it on every board. */
export async function startLookTicket(board: string, t: LookTicketInput, boardName = board): Promise<Ticket> {
  const made = await api.createTicket(board, { title: lookTicketTitle(t), body: lookTicketBody(t), status: "backlog", mode: "auto", tags: [LOOK_TAG] });
  keepLookTicket({ board, boardName, id: made.id, title: made.title, look: t.id, kind: t.kind, at: new Date().toISOString() });
  try {
    return await api.updateTicket(board, made.id, { status: "ready", oneSession: true });
  } catch {
    // Made but not started (the board refused the start): it waits in Backlog, and the Looks list still links it.
    return made;
  }
}

export function NewLookDialog({ board, boardName, base, look, onClose, onStarted, idFor }: {
  board: string;
  /** The board's name, kept with the ticket for the Looks list on other boards. */
  boardName?: string;
  /** Guide, folder and kit from `GET /api/looks`; `id` is the new look's folder name (make) or the look to change. */
  base: Omit<LookTicketInput, "kind" | "words">;
  /** The look to change; left out: a new look. */
  look?: { name: string };
  onClose: () => void;
  onStarted: (ticket: Ticket, words: string) => void;
  /** A new look: its folder name from the words (unique among the looks and open look tickets). */
  idFor?: (words: string) => string;
}) {
  const [words, setWords] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const change = !!look;
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const w = words.trim();
    if (!w || busy) return;
    setBusy(true);
    setError(null);
    try {
      const ticket = await startLookTicket(board, { ...base, id: !change && idFor ? idFor(w) : base.id, kind: change ? "change" : "make", words: w, name: look?.name }, boardName);
      onStarted(ticket, w);
    } catch (err) {
      setError((err as Error).message || "The board didn't take it. Try again.");
      setBusy(false);
    }
  };
  return (
    <Modal title={change ? `Change ${look?.name}` : "New look"} onClose={onClose} guard={!busy && !!words.trim()} className="new-look-dialog">
      <form className="form new-look-form" onSubmit={submit}>
        <p className="muted small new-look-hint">
          {change
            ? `Say what to change. Your teammate changes ${look?.name} in a small job, following the guide for looks; it keeps working as it is until then.`
            : "Describe it in your own words. Your teammate makes it in a small job, following the guide for looks, and it shows up under Yours."}
        </p>
        <label>
          {change ? "What to change" : "Describe the look"}
          <textarea autoFocus rows={4} value={words} maxLength={600} onChange={(e) => setWords(e.target.value)}
            placeholder={change ? "e.g. Bigger desks, and show who needs me at the door" : "e.g. A cosy library where each feature is a shelf"}
            onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void submit(e); }} />
        </label>
        {!change && (
          <div className="new-look-examples" role="group" aria-label="Examples">
            {EXAMPLES.map((x) => (
              <button type="button" key={x} className={`chip${words === x ? " on" : ""}`} aria-pressed={words === x} onClick={() => setWords(x)}>{x}</button>
            ))}
          </div>
        )}
        <FormError>{error}</FormError>
        <div className="form-actions">
          <ModalCancel disabled={busy} />
          <button type="submit" className="btn primary" disabled={busy || !words.trim()}>
            {busy ? "Starting…" : change ? "Ask your teammate to change it" : "Ask your teammate to make it"}
          </button>
        </div>
      </form>
    </Modal>
  );
}
