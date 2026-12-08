import { useEffect, useId, useState } from "react";
import { api, type Ticket } from "../../lib/api";
import { cardChip, crossedCount, flagTitle, foldNote, listLines, matchedWhy, readLines, undoMessage } from "./dontTouchText";

/**
 * The "Don't touch" box: folded under one row, one line each. Under it, a chip per line says how the board reads it:
 * "Checked" (a file or folder, compared with the run's changed files when it ends) or "Told" (a rule only told to
 * Claude). Used by New ticket (`DontTouchBox`) and the ticket's details (`DontTouchField`, saved when you leave the box).
 */
export function DontTouchBox({ value, onChange, onBlur, open, onToggle, optional = false, disabled = false, saveState }: {
  value: string;
  onChange: (v: string) => void;
  onBlur?: () => void;
  open: boolean;
  onToggle: () => void;
  /** New ticket: the folded row says "optional" instead of inviting a list. */
  optional?: boolean;
  disabled?: boolean;
  saveState?: "saving" | "saved" | null;
}) {
  const id = useId();
  const lines = readLines(value);
  return (
    <section className={`dont-touch${open ? " open" : ""}`}>
      <button type="button" className="fold-head dont-touch-head" aria-expanded={open} aria-controls={`${id}-body`} onClick={onToggle}>
        <span className="fold-chev side" aria-hidden>▸</span>
        <span className="fold-title">Don't touch</span>
        <span className="dont-touch-note">· {foldNote(listLines(value).length, optional)}</span>
        {saveState && <span className="dont-touch-save" aria-live="polite">{saveState === "saving" ? "Saving…" : "Saved"}</span>}
      </button>
      {open && (
        <div className="dont-touch-body" id={`${id}-body`}>
          <textarea className="dont-touch-input" aria-label="Don't touch: one file, folder or rule per line" aria-describedby={`${id}-hint`}
            value={value} disabled={disabled} rows={4} spellCheck={false} autoCapitalize="off" autoCorrect="off"
            placeholder={"src/core/\nNo new helper files"}
            onChange={(e) => onChange(e.target.value)} onBlur={onBlur}
            // Keep Enter for new lines: the dialog's and panel's own keys (⌘Enter, Esc) still work.
            onKeyDown={(e) => { if (e.key === "Enter" && !e.metaKey && !e.ctrlKey) e.stopPropagation(); }} />
          <p className="dont-touch-hint" id={`${id}-hint`}>One per line. Files and folders are checked when the run ends. Other lines are told to Claude.</p>
          {lines.length > 0 && (
            <ul className="dont-touch-lines" aria-label="How each line is read">
              {lines.map((l, i) => (
                <li key={`${i}:${l.text}`} className={`dont-touch-line ${l.kind}`} title={l.kind === "checked" ? "A file or folder: checked when the run ends" : "Not a file or folder: told to Claude, not checked"}>
                  <span className="dont-touch-kind">{l.kind === "checked" ? "Checked" : "Told"}:</span> {l.text}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}

/** The ticket's list in its details: folded at first, saved when the box loses focus (when it changed). */
export function DontTouchField({ slug, ticket, onError }: { slug: string; ticket: Ticket; onError: (msg: string) => void }) {
  const saved = (ticket.dontTouch ?? []).join("\n");
  const [text, setText] = useState(saved);
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<"saving" | "saved" | null>(null);
  // Another device or Claude changed it: show theirs unless you are typing a change of your own.
  const [base, setBase] = useState(saved);
  useEffect(() => {
    if (saved === base) return;
    if (text === base) setText(saved);
    setBase(saved);
  }, [saved]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { setText(saved); setBase(saved); setOpen(false); setState(null); }, [ticket.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const save = async () => {
    const next = listLines(text);
    if (next.join("\n") === listLines(base).join("\n")) return;
    setState("saving");
    try {
      await api.updateTicket(slug, ticket.id, { dontTouch: next });
      setBase(next.join("\n"));
      setState("saved");
    } catch (e: any) {
      setState(null);
      onError(`Don't-touch list not saved: ${e.message}`);
    }
  };
  return <DontTouchBox value={text} onChange={(v) => { setText(v); setState(null); }} onBlur={save} open={open} onToggle={() => setOpen((o) => !o)} saveState={state} />;
}

/** The card's chip: "Changed N don't-touch files" (a warning) or "Stayed inside the list" (quiet); nothing without a list. */
export function DontTouchChip({ ticket }: { ticket: Pick<Ticket, "dontTouch" | "dontTouchCheck"> }) {
  const chip = cardChip(ticket);
  if (!chip) return null;
  return chip.tone === "warn"
    ? <span className="badge dont-touch-warn" title="This ticket's run changed files on its don't-touch list. Open it to see which."><span className="same-files-mark" aria-hidden>!</span>{chip.text}</span>
    : <span className="badge dont-touch-ok" title="The last run changed nothing on this ticket's don't-touch list"><span aria-hidden>✓</span> {chip.text}</span>;
}

/**
 * The warning in the ticket's details: each crossed file and the line it matched, with "See the change" (the Changes
 * tab at the first file, when the board can show it) and "Ask Claude to undo it" (a chat message to this ticket).
 */
export function DontTouchFlag({ slug, ticket, canSee, onSee, onAsked, onError }: {
  slug: string;
  ticket: Ticket;
  /** The Changes tab lists this file. */
  canSee: (file: string) => boolean;
  onSee: (file: string) => void;
  onAsked: () => void;
  onError: (msg: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const check = ticket.dontTouchCheck;
  const n = crossedCount(check);
  if (!check || n === 0 || !ticket.dontTouch?.length) return null;
  const seeable = check.crossed.find((c) => canSee(c.file));
  const ask = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await api.chat(slug, ticket.id, undoMessage(check));
      onAsked();
    } catch (e: any) {
      onError(`Not sent: ${e.message}`);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="dont-touch-flag" role="status" aria-label={flagTitle(n)}>
      <h4><span className="same-files-mark" aria-hidden>!</span>{flagTitle(n)}</h4>
      <ul>
        {check.crossed.map((c) => (
          <li key={c.file}><code>{c.file}</code> <span className="dont-touch-why">({matchedWhy(c)})</span></li>
        ))}
        {check.moreCrossed > 0 && <li className="dont-touch-why">and {check.moreCrossed} more</li>}
      </ul>
      <div className="dont-touch-actions">
        {seeable && <button type="button" className="btn" onClick={() => onSee(seeable.file)}>See the change</button>}
        <button type="button" className="btn" disabled={busy} onClick={ask}
          title="Sends Claude a message in this ticket's chat to put these files back">
          {busy ? "Sending…" : "Ask Claude to undo it"}
        </button>
      </div>
    </section>
  );
}
