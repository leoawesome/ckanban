import { useEffect, useRef, useState, type ReactNode } from "react";
import { api } from "../../lib/api";
import { chipText, type ContextView } from "../chat/contextText";
import { messageHash, useHelper } from "../helper/helper";
import { onAlertLink } from "../helper/push";
import { CheckIcon, ChevronDownIcon, ChevronRightIcon } from "../../components/icons";
import { placeLabel, type Place } from "../board/columns";
import { Modal } from "../../components/Modal";
import { useLayer } from "../../lib/layers";

/** The helper's line about this ticket's open wait (the Inbox's "Urgent: Phone 14:02; …") and its message, while the helper is on. */
function useHelperLine(slug: string, ticketId: string): { line: string; msg?: string } | null {
  const { status } = useHelper();
  const key = `${slug}/${ticketId}`;
  const line = status?.on ? status.lines[key] : undefined;
  return line ? { line, msg: status?.lineMsg?.[key] } : null;
}

/** How full the chat's memory is ("38%"), from the last check only (the Context panel itself checks); null before one. */
export function useChatMemory(slug: string, id: string, on: boolean, kind: "ticket" | "chat" = "ticket"): string | null {
  const [ctx, setCtx] = useState<ContextView | null>(null);
  useEffect(() => {
    if (!on) return;
    let live = true;
    (kind === "ticket" ? api.ticketContext(slug, id) : api.chatContext(slug, id)).then((v) => live && setCtx(v), () => {});
    return () => { live = false; };
  }, [slug, id, on, kind]);
  return ctx?.result ? chipText(ctx) : null;
}

interface Extras {
  slug: string;
  ticketId: string;
  /** The plan used, "6% of 5-hour · 1.2% of week", or null before the plan numbers are known. */
  cost: string | null;
  /** The same in a full sentence: the row's tooltip. */
  costTitle?: string;
  onCost: () => void;
  /** Missing: the ticket's AI has no Context panel, or the ticket had no chat yet (the row is left out). */
  onContext?: () => void;
}

export function TicketSheet({ title, desk, details, columns, current, moveOff, onMove, onRename, focusMove, guard, onClose,
  teammate, model, modelUsed, doing, editing, face, tags, footer }: {
  /** The ticket's tag editor, under the teammate line. */
  tags?: ReactNode;
  teammate: ReactNode;
  /** The model button at the right of the teammate's name, and the "Last run used …" line under what it does now. */
  model?: ReactNode;
  modelUsed?: ReactNode;
  /** What the teammate does now, under its name: "Working for 3m: editing Chat.tsx", "Idle". */
  doing: ReactNode;
  editing: boolean;
  face: ReactNode;
  footer: ReactNode;
  title: string;
  desk?: ReactNode;
  details?: ReactNode;
  columns: { value: string; label: string; hint?: string }[];
  current: Place;
  /** A change of status is on its way. */
  moveOff?: boolean;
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
    // The top row holds only ×; the title is the dialog's name and sits under them, a tap to edit it.
    <Modal title={title} hideTitle onClose={onClose} className="ticket-sheet" focusDialog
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
            <div className="ts-row static ts-who">{face}<span className="ts-who-text">
              <span className="ts-who-top"><b>{teammate}</b>{model}</span>
              <span className="ts-doing">{doing}</span>
              {modelUsed}
            </span></div>
            {tags && <div className="ts-tags">{tags}</div>}
            <button aria-label={`Change status: ${column}`} ref={moveButton} type="button" className="ts-row change-status" disabled={moveOff} aria-expanded={moving} onClick={() => setMoving(!moving)}>
              <span>Change status</span><span className="ts-row-value">{column} <ChevronDownIcon size={12} /></span>
            </button>
          </div>
          {moving && !moveOff && (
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

export function TicketExtras({ slug, ticketId, cost, costTitle, onCost, onContext, onClose }: Extras & { onClose?: () => void }) {
  const alert = useHelperLine(slug, ticketId);
  const memory = useChatMemory(slug, ticketId, !!onContext);
  const go = (fn: () => void) => () => { onClose?.(); fn(); };
  // Nothing to say (no chat yet): the box and its heading go too (styles.css, .details-group:empty).
  if (!cost && !onContext && !alert) return null;
  return (
    <div className="ts-rows">
      {cost && <Row label="Plan used" value={cost} title={costTitle} onClick={go(onCost)} />}
      {onContext && <Row label="Chat memory used" value={memory ?? "Check"} onClick={go(onContext)} />}
      {alert && <details><summary>Alerts</summary>
        {alert.msg
          ? <a className="ts-row" href={messageHash(alert.msg)} onClick={(e) => { onAlertLink(e); onClose?.(); }}><span className="ts-row-label">Alerts for this ticket<small>{alert.line}</small></span><span className="ts-row-value">Open <ChevronRightIcon size={12} /></span></a>
          : <div className="ts-row static"><span className="ts-row-label">Alerts for this ticket<small>{alert.line}</small></span></div>}
      </details>}
    </div>
  );
}

function Row({ label, value, title, onClick }: { label: string; value?: string; title?: string; onClick: () => void }) {
  return (
    <button type="button" className="ts-row" title={title} onClick={onClick}>
      <span className="ts-row-label">{label}</span>
      <span className="ts-row-value">{value}<ChevronRightIcon size={12} /></span>
    </button>
  );
}
