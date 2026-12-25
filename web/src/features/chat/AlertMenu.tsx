import { useEffect, useRef, useState } from "react";
import { MoreIcon } from "../../components/icons";
import { MenuSheet } from "../../components/MenuSheet";
import { afterBackSteps } from "../../app/backEntry";
import { useLayer } from "../../lib/layers";
import { shortSnoozes, type SnoozeLength } from "../../lib/snooze";
import { STOP_HINT } from "../helper/helper";

/**
 * An alert's ⋯: Stop reminders ("Seen it, I'll do it later", when it isn't the main button), Not urgent and Details
 * (each only when given). In the Inbox it starts with the ticket's own Mark done and Snooze (an hour, the morning, a day). A bottom sheet on a phone.
 * Also the Details page's ⋯.
 */
export function CardMenu({ disabled, onStop, onNotUrgent, onDetails, onDone, onSnooze }: { disabled: boolean; onStop?: () => void; onNotUrgent: () => void; onDetails?: () => void; onDone?: () => void; onSnooze?: (len?: SnoozeLength) => void }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  useLayer(() => {
    setOpen(false);
    button.current?.focus();
  }, { active: open });
  useEffect(() => {
    if (!open) return;
    requestAnimationFrame(() => menu.current?.querySelector<HTMLButtonElement>("[role=menuitem]")?.focus());
    const onDown = (e: MouseEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);
  const pick = (f: () => void) => () => { setOpen(false); f(); };
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const list = [...(menu.current?.querySelectorAll<HTMLButtonElement>("[role=menuitem]") ?? [])];
    const at = list.indexOf(document.activeElement as HTMLButtonElement);
    list[(at + (e.key === "ArrowDown" ? 1 : -1) + list.length) % list.length]?.focus();
  };
  return (
    <div className="alert-more" ref={root}>
      <button ref={button} className="btn alert-more-btn" aria-label="More for this alert" aria-haspopup="menu" aria-expanded={open} disabled={disabled}
        onClick={() => setOpen((v) => !v)}>
        <MoreIcon size={16} />
      </button>
      {open && (
        <MenuSheet onClose={() => setOpen(false)}>
          <div className="inbox-menu alert-menu" role="menu" ref={menu} onKeyDown={onKey}>
            {onDone && <button role="menuitem" className="menu-item" onClick={pick(onDone)}><span className="menu-label">Mark done</span></button>}
            {onSnooze && [...shortSnoozes(), { label: "Snooze for a day", title: "Hide it for a day, or until something changes", len: "day" as const }].map((s) => (
              <button key={s.label} role="menuitem" className="menu-item" title={s.title} onClick={pick(() => onSnooze(s.len))}><span className="menu-label">{s.label}</span></button>
            ))}
            {(onDone || onSnooze) && <div className="menu-sep" role="separator" />}
            {onStop && (
              <button role="menuitem" className="menu-item" onClick={pick(onStop)}>
                <span className="menu-label">Stop reminders<span className="menu-sub">{STOP_HINT}</span></span>
              </button>
            )}
            <button role="menuitem" className="menu-item" onClick={pick(onNotUrgent)}><span className="menu-label">Not urgent</span></button>
            {onDetails && <button role="menuitem" className="menu-item" onClick={pick(() => afterBackSteps(onDetails))}><span className="menu-label">Details</span></button>}
          </div>
        </MenuSheet>
      )}
    </div>
  );
}
