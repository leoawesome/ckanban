// The teammate editor's "Learned" row and the list it opens (a sheet on a phone, a dialog on a desktop): every line the
// teammate is told in a new huddle, under "All boards" and "This board only", newest first. Each line says where it came
// from (a huddle, with a link to it, or "You wrote this") and has a remove button; lines can be added at the bottom.
// Counting and words are in learnedText.ts; saving goes through the Team tab's saveNotes (PUT .../huddle-notes/:role/:scope).
// A huddle can save a lesson while the list is open, and a save replaces the whole file, so the list reloads the notes when
// it opens and each change (add, remove, Undo) re-reads the latest notes and applies only itself to them.
import { useEffect, useState, type FormEvent } from "react";
import type { HuddleNote } from "../../lib/api";
import { Modal } from "../../components/Modal";
import { Select } from "../../components/Select";
import { ChevronRightIcon, CloseIcon } from "../../components/icons";
import { toast } from "../../components/toast";
import { usePhone } from "../../hooks/usePhone";
import { learnedCount, learnedLines, learnedRowText, learnedSource, learnedTitle, type NotesScope, type RoleNotes } from "./learnedText";

export interface LearnedProps {
  /** The teammate's name (its notes files are keyed by it). */
  name: string;
  /** Its notes in both scopes; null while loading. */
  notes: RoleNotes | null;
  cap: number;
  /** Where a new line goes first: the scope the teammate itself is saved in. */
  defaultScope: NotesScope;
  onSave: (scope: NotesScope, list: HuddleNote[]) => Promise<boolean>;
  /** Read the teammate's latest notes from the board (and show them); null if that failed (it says so). */
  onReload: () => Promise<RoleNotes | null>;
  /** The ticket a huddle sits on (null: not on this board, no link). */
  ticketOf: (huddleId: string) => string | null;
  onOpenHuddle?: (ticketId: string, huddleId: string) => void;
}

/** Today as "2026-12-16" in the user's own time zone (not UTC, which is a day off around midnight in many places). */
const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const same = (a: HuddleNote, b: HuddleNote) => a.text === b.text && a.by === b.by && a.date === b.date && a.huddle === b.huddle;

/** Put a removed line back where it was: before the line that followed it, else after the one before it, else at its old
 *  place. Null when it is back already. */
function putBack(list: HuddleNote[], note: HuddleNote, at: number, prev: HuddleNote | undefined, next: HuddleNote | undefined): HuddleNote[] | null {
  if (list.some((n) => same(n, note))) return null;
  let i = next ? list.findIndex((n) => same(n, next)) : -1;
  if (i < 0 && prev) { const p = list.findIndex((n) => same(n, prev)); if (p >= 0) i = p + 1; }
  if (i < 0) i = Math.min(at, list.length);
  return [...list.slice(0, i), note, ...list.slice(i)];
}
const GROUPS: [NotesScope, string][] = [["general", "All boards"], ["repo", "This board only"]];

/** The plain row under Files, Joins and Use on: "Learned · 3 things ›". */
export function LearnedRow(props: LearnedProps) {
  const [open, setOpen] = useState(false);
  const n = props.notes ? learnedCount(props.notes, props.cap) : null;
  return (
    <>
      <button type="button" className="tme-row tme-row-btn" onClick={() => setOpen(true)} disabled={!props.notes} aria-haspopup="dialog">
        <span className="tme-row-k">Learned</span>
        <span className={`tme-row-v${n ? " learned" : ""}`}>{n === null ? "Loading…" : learnedRowText(n)}</span>
        <span className="tme-row-chev" aria-hidden><ChevronRightIcon size={16} /></span>
      </button>
      {open && props.notes && <LearnedList {...props} notes={props.notes} onClose={() => setOpen(false)} />}
    </>
  );
}

function LearnedList({ name, notes, cap, defaultScope, onSave, onReload, ticketOf, onOpenHuddle, onClose }: LearnedProps & { notes: RoleNotes; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const [text, setText] = useState("");
  const [scope, setScope] = useState<NotesScope>(defaultScope);
  const n = learnedCount(notes, cap);
  // Phone: focus the sheet, not the add field, so the keyboard doesn't cover the list on open.
  const phone = usePhone();

  // Show what huddles saved since the Team tab last loaded.
  useEffect(() => { void onReload(); }, []);

  /** Apply one change to the latest notes of a scope and save them. `edit` returns null when there is nothing to save. */
  const change = async (s: NotesScope, edit: (list: HuddleNote[]) => HuddleNote[] | null): Promise<boolean> => {
    const latest = await onReload();
    if (!latest) return false;
    const next = edit(latest[s]);
    return next ? onSave(s, next) : true;
  };
  const withBusy = async (run: () => Promise<boolean>) => {
    setBusy(true);
    try { return await run(); } finally { setBusy(false); }
  };
  const remove = async (s: NotesScope, at: number) => {
    const list = notes[s];
    const note = list[at];
    if (!note) return;
    const prev = list[at - 1], next = list[at + 1];
    let gone = false;
    const ok = await withBusy(() => change(s, (l) => {
      const i = l.findIndex((n) => same(n, note));
      if (i < 0) return null;
      gone = true;
      return l.filter((_, j) => j !== i);
    }));
    // Undo outlives the list (the toast stays after it closes): it puts back this one line, keeping every other change.
    if (ok && gone) toast("Removed", { action: { label: "Undo", run: () => { void change(s, (l) => putBack(l, note, at, prev, next)); } } });
  };
  const add = async (e: FormEvent) => {
    e.preventDefault();
    const t = text.trim();
    if (!t || busy) return;
    const note: HuddleNote = { text: t, by: "you", date: today(), huddle: null };
    if (await withBusy(() => change(scope, (l) => [note, ...l]))) setText("");
  };

  return (
    <Modal title={learnedTitle(name, n)} onClose={onClose} className="ln-sheet" guard={!!text.trim()} focusDialog={phone}>
      <div className="ln-body">
        <p className="ln-lead">It is told these in every new huddle. Remove one and it's gone from the next huddle.</p>
        {GROUPS.map(([s, title]) => {
          const lines = learnedLines(notes, s, cap);
          return (
            <section key={s} className="ln-grp" aria-label={title}>
              <h4 className="ln-grp-h">{title}</h4>
              {!lines.length ? <p className="ln-none">Nothing yet.</p> : (
                <ul className="ln-list">
                  {lines.map((l) => {
                    const ticket = l.note.huddle ? ticketOf(l.note.huddle) : null;
                    return (
                      <li key={`${l.at}:${l.note.text}`} className={`ln-line${l.sent ? "" : " unsent"}`}>
                        <div className="ln-text">
                          {l.note.text}
                          <small>
                            {learnedSource(l.note)}
                            {ticket && onOpenHuddle && <> · <button type="button" className="link-btn" onClick={() => { onClose(); onOpenHuddle(ticket, l.note.huddle!); }}>open huddle</button></>}
                            {!l.sent && <> · <span className="ln-unsent">Not sent: only the first {cap} go in</span></>}
                          </small>
                        </div>
                        <button type="button" className="icon-btn ln-x" onClick={() => remove(s, l.at)} disabled={busy} aria-label={`Remove: ${l.note.text}`} title="Remove">
                          <CloseIcon size={16} />
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>
          );
        })}
        <form className="ln-add" onSubmit={add}>
          <input value={text} onChange={(e) => setText(e.target.value)} maxLength={400} disabled={busy} aria-label="Add something it should know"
            placeholder="Add something it should know" />
          <Select ariaLabel="Where it applies" className="ln-scope" value={scope} onChange={setScope}
            options={[{ value: "general", label: "All boards" }, { value: "repo", label: "This board only" }]} />
          <button type="submit" className="btn" disabled={busy || !text.trim()}>Add</button>
        </form>
      </div>
    </Modal>
  );
}
