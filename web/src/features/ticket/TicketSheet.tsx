import { useEffect, useRef, useState, type ReactNode } from "react";
import { api, type HelpKind } from "../../lib/api";
import { chipText, type ContextView } from "../chat/contextText";
import { HELP_ITEMS, type HelpState } from "../../app/HelpMenu";
import { messageHash, useHelper } from "../helper/helper";
import { PinIcon, CheckIcon, ChevronDownIcon, ChevronRightIcon } from "../../components/icons";
import { placeLabel, type Place } from "../board/columns";
import { Modal } from "../../components/Modal";
import { useLayer } from "../../lib/layers";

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
  help: HelpState;
  onHelp: (kind: HelpKind) => void;
}

export function TicketSheet({ title, desk, details, columns, current, onMove, onRename, focusMove, guard, onClose,
  teammate, doing, editing, face, tags, menu, footer, pin }: {
  /** The ticket's tag editor, under the teammate line. */
  tags?: ReactNode;
  pin?: { on: boolean; toggle: () => void } | null;
  teammate: string;
  /** What the teammate does now, under its name: "Working for 3m: editing Chat.tsx", "Idle". */
  doing: ReactNode;
  editing: boolean;
  face: ReactNode;
  menu: ReactNode;
  footer: ReactNode;
  title: string;
  desk?: ReactNode;
  details?: ReactNode;
  columns: { value: string; label: string; hint?: string }[];
  current: Place;
  onMove: (column: string) => void;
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
  // Esc in the edit box cancels the edit only (the sheet's own Esc would close it), as Cancel does.
  useLayer(() => { setName(title); finishRename(); }, { active: renaming });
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
  const column = columns.find(c => c.value === current)?.label ?? placeLabel(current);
  return (
    // The top row holds only pin, ⋯ and ×; the title is the dialog's name and sits under them, a tap to edit it.
    <Modal title={title} hideTitle onClose={onClose} className="ticket-sheet" focusDialog
      beforeClose={!editing && !renaming && <>
        {pin && <button type="button" className="icon-btn pin-toggle" aria-label={pin.on ? "Unpin" : "Pin to top"} aria-pressed={pin.on} onClick={pin.toggle}><PinIcon size={16} /></button>}
        {menu}
      </>}
      guard={guard || (renaming && name !== title)}>
      <div ref={box} className="ts-body">
        {!editing && <>
          {renaming ? (
            <div className="ts-rename">
              <textarea disabled={saving} aria-label="Title" rows={3} value={name} autoFocus onChange={(e) => setName(e.target.value)}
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
          ) : (
            <button ref={renameButton} type="button" className="ts-title" aria-label={`Title: ${title}. Tap to edit`}
              onClick={() => { setName(title); setRenameError(null); setRenaming(true); }}>
              <span className="ts-title-text">{title}</span>
              <small aria-hidden>Tap to edit</small>
            </button>
          )}
        </>}
        {!editing && !renaming && <>
          <div className="ts-controls">
            <div className="ts-row static ts-who">{face}<span className="ts-who-text"><b>{teammate}</b><span className="ts-doing">{doing}</span></span></div>
            {tags && <div className="ts-tags">{tags}</div>}
            <button aria-label={`Change status: ${column}`} ref={moveButton} type="button" className="ts-row change-status" aria-expanded={moving} onClick={() => setMoving(!moving)}>
              <span>Change status</span><span className="ts-row-value">{column} <ChevronDownIcon size={12} /></span>
            </button>
          </div>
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
        </>}
        {!renaming && details && <div className="ts-details">{details}</div>}
        {!editing && !renaming && <>
          {desk}
        </>}
      </div>
      {!editing && !renaming && <div className="ticket-footer panel-ticket">
        {footer}
      </div>}
    </Modal>
  );
}

export function TicketExtras({ slug, ticketId, cost, onCost, onContext, help, onHelp, onClose }: Extras & { onClose?: () => void }) {
  const alert = useHelperLine(slug, ticketId);
  const [ctx, setCtx] = useState<ContextView | null>(null);
  const hasContext = !!onContext;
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
      {cost && <Row label="Plan used" value={cost} onClick={go(onCost)} />}
      {onContext && <Row label="Chat memory used" value={memory ?? "Check"} onClick={go(onContext)} />}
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

function Row({ label, sub, value, onClick, disabled }: { label: string; sub?: string; value?: string; onClick: () => void; disabled?: boolean }) {
  return (
    <button type="button" className="ts-row" onClick={onClick} disabled={disabled}>
      <span className="ts-row-label">{label}{sub && <small>{sub}</small>}</span>
      <span className="ts-row-value">{value}<ChevronRightIcon size={12} /></span>
    </button>
  );
}
