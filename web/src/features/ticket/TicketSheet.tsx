import { useEffect, useRef, useState, type ReactNode } from "react";
import { api, type HelpKind } from "../../lib/api";
import { chipText, type ContextView } from "../chat/contextText";
import { HELP_ITEMS, type HelpState } from "../../app/HelpMenu";
import { messageHash, useHelper } from "../helper/helper";
import { CheckIcon, ChevronRightIcon } from "../../components/icons";
import { Modal } from "../../components/Modal";

/** The helper's line about this ticket's open wait (the Inbox's "Urgent: Phone 14:02; …") and its message, while the helper is on. */
export function useHelperLine(slug: string, ticketId: string): { line: string; msg?: string } | null {
  const { status } = useHelper();
  const key = `${slug}/${ticketId}`;
  const line = status?.on ? status.lines[key] : undefined;
  return line ? { line, msg: status?.lineMsg?.[key] } : null;
}

interface Extras {
  slug: string;
  ticketId: string;
  /** The plan used, "6% of 5-hour · 1.2% of week", or null before the plan numbers are known. */
  cost: string | null;
  onCost: () => void;
  /** Missing: the ticket's AI has no Context panel (the row is left out). */
  onContext?: () => void;
  pin?: { on: boolean; toggle: () => void } | null;
  help: HelpState;
  onHelp: (kind: HelpKind) => void;
}

export function TicketSheet({ title, desk, details, columns, current, onMove, goal, onRename, focusMove, guard, onClose,
  teammate, openDesk, editing, ...extras }: Extras & {
  teammate: string;
  openDesk: () => void;
  editing: boolean;
  title: string;
  desk?: ReactNode;
  details?: ReactNode;
  columns: { value: string; label: string; hint?: string }[];
  current: string;
  onMove: (column: string) => void;
  /** "Show me where" for a ticket that waits on the user: its button words and action. */
  goal?: { label: string; onGo: () => void } | null;
  onRename: (title: string) => Promise<void>;
  focusMove?: boolean;
  /** Typed work in `details` (an edited description): closing asks first. */
  guard?: boolean;
  onClose: () => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [moving, setMoving] = useState(!!focusMove);
  const moveButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!moving) return;
    const frame = requestAnimationFrame(() => box.current?.querySelector<HTMLButtonElement>(".ts-col.current")?.focus());
    return () => cancelAnimationFrame(frame);
  }, [moving]);
  const [renaming, setRenaming] = useState(false);
  const renameButton = useRef<HTMLButtonElement>(null);
  const finishRename = () => {
    setRenaming(false);
    requestAnimationFrame(() => renameButton.current?.focus());
  };
  const [name, setName] = useState(title);
  const [saving, setSaving] = useState(false);
  const [renameError, setRenameError] = useState<string | null>(null);
  const saveName = async () => {
    if (saving) return;
    const t = name.replace(/\s*\n\s*/g, " ").trim();
    if (!t || t === title) return finishRename();
    setSaving(true);
    setRenameError(null);
    try {
      await onRename(t);
      finishRename();
    } catch (e) {
      setRenameError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };
  const column = columns.find(c => c.value === current)?.label ?? current;
  return (
    <Modal title="Ticket details" onClose={onClose} className="ticket-sheet" focusDialog
      guard={guard || (renaming && name !== title)}>
      <div ref={box} className="ts-body">
        {!editing && <>
          {renaming ? (
            <div className="ts-rename">
              <textarea disabled={saving} aria-label="Title" rows={2} value={name} autoFocus onChange={(e) => setName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); void saveName(); }
                  else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setName(title); finishRename(); }
                }} />
              {renameError && <div className="form-error">Title not saved: {renameError}</div>}
              <div className="ts-rename-actions">
                <button type="button" className="btn" disabled={saving} onClick={() => { setName(title); finishRename(); }}>Cancel</button>
                <button type="button" className="btn primary" disabled={saving || !name.trim()} onClick={() => void saveName()}>{saving ? "Saving…" : "Save"}</button>
              </div>
            </div>
          ) : <div className="ts-title"><h3>{title}</h3>
            <button ref={renameButton} type="button" className="btn ghost small" onClick={() => { setName(title); setRenameError(null); setRenaming(true); }}>Rename</button>
          </div>}
        </>}
        {!editing && !renaming && <>
          <button ref={moveButton} type="button" className="ts-row" aria-expanded={moving} onClick={() => setMoving(!moving)}>
            Column <span className="ts-row-value">{column} <ChevronRightIcon size={12} /></span>
          </button>
          {moving && (
            <div className="ts-cols" role="group" aria-label="Move to">
              {columns.map((c) => {
                const here = c.value === current;
                const hint = c.hint;
                return (
                  <button key={c.value} type="button" className={`ts-col sp-col-${c.value}${here ? " current" : ""}`} aria-pressed={here}
                    onClick={() => { if (here) { setMoving(false); moveButton.current?.focus(); } else { onClose(); onMove(c.value); } }}>
                    <span className="sp-dot" aria-hidden />
                    <span className="ts-col-text">{c.label}{hint && <small>{hint}</small>}</span>
                    <span className="ts-col-tick" aria-hidden>{here && <CheckIcon size={16} />}</span>
                  </button>
                );
              })}
            </div>
          )}
          <DeskRow teammate={teammate} openDesk={openDesk} />
        </>}
        {!editing && !renaming && goal && (
          <button type="button" className="btn primary ts-goal" onClick={() => { onClose(); goal.onGo(); }}>{goal.label} <ChevronRightIcon size={12} /></button>
        )}
        {!renaming && details && <div className="ts-details">{details}</div>}
        {!editing && !renaming && <>
          {desk}
          <TicketExtras {...extras} onClose={onClose} />
        </>}
      </div>
    </Modal>
  );
}

export function TicketExtras({ slug, ticketId, cost, onCost, onContext, pin, help, onHelp, onClose }: Extras & { onClose?: () => void }) {
  const alert = useHelperLine(slug, ticketId);
  const [ctx, setCtx] = useState<ContextView | null>(null);
  const [expanded, setExpanded] = useState(false);
  const hasContext = expanded && !!onContext;
  useEffect(() => {
    if (!hasContext) return;
    let live = true;
    // The last check's result only (no new check): the Context panel itself checks when opened.
    api.ticketContext(slug, ticketId, false).then((v) => live && setCtx(v), () => {});
    return () => { live = false; };
  }, [slug, ticketId, hasContext]);
  const go = (fn: () => void) => () => { onClose?.(); fn(); };
  const helpItems = HELP_ITEMS.filter((i) => help.available[i.kind]);
  const memory = ctx?.result ? chipText(ctx) : null;
  return (
    <div className="ts-rows">
      {(cost || onContext) && <details onToggle={e => setExpanded(e.currentTarget.open)}><summary>Usage and chat memory</summary>
        {cost && <Row label="Plan used" value={cost} onClick={go(onCost)} />}
        {onContext && <Row label="Chat memory used" value={memory ?? "Check"} onClick={go(onContext)} />}
      </details>}
      {pin && <Row label="Pin to top" value={pin.on ? "On" : "Off"} pressed={pin.on} onClick={pin.toggle} />}
      {(alert || helpItems.length > 0) && <details><summary>Help and alerts</summary>
        {alert && (alert.msg
          ? <a className="ts-row" href={messageHash(alert.msg)} onClick={onClose}><span className="ts-row-label">Alerts for this ticket<small>{alert.line}</small></span><span className="ts-row-value">Open <ChevronRightIcon size={12} /></span></a>
          : <div className="ts-row static"><span className="ts-row-label">Alerts for this ticket<small>{alert.line}</small></span></div>)}
        {helpItems.length > 0 && <div className="ts-label ts-help-label">Help me understand</div>}
        {helpItems.map((i) => (
          <Row key={i.kind} label={i.question} sub={help.busy.includes(i.kind) ? "Working on it…" : i.hint} disabled={help.busy.includes(i.kind)}
            onClick={go(() => onHelp(i.kind))} />
        ))}
      </details>}
    </div>
  );
}

export function DeskRow({ teammate, openDesk }: { teammate: string; openDesk: () => void }) {
  return <Row label="At this desk" value={teammate} onClick={openDesk} />;
}

function Row({ label, sub, value, onClick, pressed, disabled }: { label: string; sub?: string; value?: string; onClick: () => void; pressed?: boolean; disabled?: boolean }) {
  return (
    <button type="button" className="ts-row" onClick={onClick} aria-pressed={pressed} disabled={disabled}>
      <span className="ts-row-label">{label}{sub && <small>{sub}</small>}</span>
      <span className="ts-row-value">{value}{pressed === undefined && <ChevronRightIcon size={12} />}</span>
    </button>
  );
}
