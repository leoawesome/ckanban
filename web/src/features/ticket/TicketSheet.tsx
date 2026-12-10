import { useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { api, type HelpKind } from "../../lib/api";
import { chipText, type ContextView } from "../chat/contextText";
import { HELP_ITEMS, type HelpState } from "../../app/HelpMenu";
import { messageHash, useHelper } from "../helper/helper";
import { CheckIcon, ChevronRightIcon } from "../../components/icons";
import { Modal } from "../../components/Modal";
import { columnHint, PHONE_MOVE_HINT, type Status } from "../board/columns";
import { ChatBot } from "../chat/ConvTurn";
import { useBotName } from "../avatar/AvatarFace";

/** The helper's line about this ticket's open wait (the Inbox's "Urgent: Phone 14:02; …") and its message, while the helper is on. */
export function useHelperLine(slug: string, ticketId: string): { line: string; msg?: string } | null {
  const { status } = useHelper();
  const key = `${slug}/${ticketId}`;
  const line = status?.on ? status.lines[key] : undefined;
  return line ? { line, msg: status?.lineMsg?.[key] } : null;
}

/**
 * Phones: the ticket's details sheet, opened by tapping the title in the header: the whole title, Move to first (every
 * column, as the old status picker), then what the old Ticket tab showed (`details`: status, actions, links and the
 * description), then cost, chat memory, pin, star, alerts, rename and help.
 * `focusMove`: opened by M / "Move to a column…": the keyboard lands on the current column.
 */
export function TicketSheet({ slug, ticketId, title, details, columns, current, onMove, goal, cost, onCost, onContext, pin, star,
  help, onHelp, onRename, focusMove, guard, onClose }: {
  slug: string;
  ticketId: string;
  title: string;
  /** The ticket's details (the old Ticket tab), under Move to. */
  details?: ReactNode;
  columns: { value: string; label: string; hint?: string }[];
  current: string;
  onMove: (column: string) => void;
  /** "Show me where" for a ticket that waits on the user: its button words and action. */
  goal?: { label: string; onGo: () => void } | null;
  /** The plan used, "6% of 5-hour · 1.2% of week", or null before the plan numbers are known. */
  cost: string | null;
  onCost: () => void;
  /** Missing: the ticket's AI has no Context panel (the row is left out). */
  onContext?: () => void;
  pin?: { on: boolean; toggle: () => void } | null;
  star: { on: boolean; toggle: () => void };
  help: HelpState;
  onHelp: (kind: HelpKind) => void;
  onRename: (title: string) => Promise<void>;
  focusMove?: boolean;
  /** Typed work in `details` (an edited description): closing asks first. */
  guard?: boolean;
  onClose: () => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const alert = useHelperLine(slug, ticketId);
  // The ticket's AI (the panel's ChatBot): the Move to hints name it.
  const aiName = useBotName(useContext(ChatBot));
  const [ctx, setCtx] = useState<ContextView | null>(null);
  const hasContext = !!onContext;
  useEffect(() => {
    if (!hasContext) return;
    let live = true;
    // The last check's result only (no new check): the Context panel itself checks when opened.
    api.ticketContext(slug, ticketId, false).then((v) => live && setCtx(v), () => {});
    return () => { live = false; };
  }, [slug, ticketId, hasContext]);
  useEffect(() => {
    if (!focusMove) return;
    requestAnimationFrame(() => box.current?.closest(".modal")?.querySelector<HTMLButtonElement>(".ts-col.current")?.focus());
  }, [focusMove]);
  const [renaming, setRenaming] = useState(false);
  const [name, setName] = useState(title);
  const [saving, setSaving] = useState(false);
  const [renameError, setRenameError] = useState<string | null>(null);
  const saveName = async () => {
    const t = name.replace(/\s*\n\s*/g, " ").trim();
    if (!t || t === title) return setRenaming(false);
    setSaving(true);
    setRenameError(null);
    try {
      await onRename(t);
      setRenaming(false);
    } catch (e) {
      setRenameError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };
  const go = (fn: () => void) => () => { onClose(); fn(); };
  const helpItems = HELP_ITEMS.filter((i) => help.available[i.kind]);
  const memory = ctx?.result ? chipText(ctx) : null;
  return (
    <Modal title={title} onClose={onClose} className="ticket-sheet" focusDialog guard={guard}>
      <div ref={box} className="ts-body">
        <div className="ts-label" id="ts-move">Move to</div>
        <div className="ts-cols" role="group" aria-labelledby="ts-move">
          {columns.map((c) => {
            const here = c.value === current;
            const hint = PHONE_MOVE_HINT[c.value as Status] && columnHint(PHONE_MOVE_HINT[c.value as Status]!, aiName);
            return (
              <button key={c.value} type="button" className={`ts-col sp-col-${c.value}${here ? " current" : ""}`} aria-pressed={here}
                onClick={() => { onClose(); if (!here) onMove(c.value); }}>
                <span className="sp-dot" aria-hidden />
                <span className="ts-col-text">{c.label}{hint && <small>{hint}</small>}</span>
                <span className="ts-col-tick" aria-hidden>{here && <CheckIcon size={16} />}</span>
              </button>
            );
          })}
        </div>
        {goal && (
          <button type="button" className="btn primary ts-goal" onClick={go(goal.onGo)}>{goal.label} <ChevronRightIcon size={12} /></button>
        )}
        {details && <div className="ts-details">{details}</div>}
        <div className="ts-rows">
          {cost && <Row label="Plan used" value={cost} onClick={go(onCost)} />}
          {onContext && <Row label="Chat memory used" value={memory ?? "Check"} onClick={go(onContext)} />}
          {pin && <Row label="Pin to top" value={pin.on ? "On" : "Off"} pressed={pin.on} onClick={pin.toggle} />}
          <Row label="Star as important" value={star.on ? "On" : "Off"} pressed={star.on} onClick={star.toggle} />
          {alert && (alert.msg
            ? <a className="ts-row" href={messageHash(alert.msg)} onClick={onClose}><span className="ts-row-label">Alerts for this ticket<small>{alert.line}</small></span><span className="ts-row-value">Open <ChevronRightIcon size={12} /></span></a>
            : <div className="ts-row static"><span className="ts-row-label">Alerts for this ticket<small>{alert.line}</small></span></div>)}
          {renaming ? (
            <div className="ts-rename">
              <textarea aria-label="Title" rows={2} value={name} autoFocus onChange={(e) => setName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); void saveName(); }
                  else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setName(title); setRenaming(false); }
                }} />
              {renameError && <div className="form-error">Title not saved: {renameError}</div>}
              <div className="ts-rename-actions">
                <button type="button" className="btn" onClick={() => { setName(title); setRenaming(false); }}>Cancel</button>
                <button type="button" className="btn primary" disabled={saving || !name.trim()} onClick={() => void saveName()}>{saving ? "Saving…" : "Save"}</button>
              </div>
            </div>
          ) : <Row label="Rename" onClick={() => { setName(title); setRenaming(true); }} />}
          {helpItems.length > 0 && <div className="ts-label ts-help-label">Help me understand</div>}
          {helpItems.map((i) => (
            <Row key={i.kind} label={i.question} sub={help.busy.includes(i.kind) ? "Working on it…" : i.hint} disabled={help.busy.includes(i.kind)}
              onClick={go(() => onHelp(i.kind))} />
          ))}
        </div>
      </div>
    </Modal>
  );
}

function Row({ label, sub, value, onClick, pressed, disabled }: { label: string; sub?: string; value?: string; onClick: () => void; pressed?: boolean; disabled?: boolean }) {
  return (
    <button type="button" className="ts-row" onClick={onClick} aria-pressed={pressed} disabled={disabled}>
      <span className="ts-row-label">{label}{sub && <small>{sub}</small>}</span>
      <span className="ts-row-value">{value}{pressed === undefined && <ChevronRightIcon size={12} />}</span>
    </button>
  );
}
