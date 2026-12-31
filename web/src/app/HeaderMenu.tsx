import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { MoreIcon } from "../components/icons";
import { useLayer } from "../lib/layers";
import { Keys } from "../components/KeyHint";
import { MenuSheet } from "../components/MenuSheet";
import { ThemePicker } from "./ThemePicker";

export interface MenuItem {
  label: string;
  onSelect: () => void;
  icon?: ReactNode;
  /** Its keys, drawn as badges at the right edge: ["G", "then", "C"]. */
  keys?: string[];
  /** A muted second line under the label. */
  sub?: string;
  /** Right-aligned extra, e.g. a count or a need-chip. */
  badge?: ReactNode;
  title?: string;
  /** Destructive (red), e.g. Stop agents in the huddle's phone sheet. */
  danger?: boolean;
  /** Why it can't be picked (e.g. the ticket's AI has no / menu): phone sheets (MoreSheet) show the row greyed with this
   *  line under its label, and a tap does nothing. */
  off?: string;
}

/** "⋯" overflow menu at the end of the top bar for things you need now and then. ↑↓ move, Esc closes. */
export function HeaderMenu({ items, footer, alert, keyHint, icon, trigger, title, isNew, disabled, label = "More", theme = true }: {
  icon?: ReactNode;
  /** Its words, for a main button (New automation) instead of the ⋯ icon. */
  trigger?: ReactNode; disabled?: boolean;
  /** A main button's tooltip, or another one than the name on the ⋯. */
  title?: string;
  /** The page's own New button: Shift+N presses it (App.tsx). */
  isNew?: boolean;
  items: MenuItem[]; footer?: string | null; alert?: boolean; keyHint?: ReactNode;
  /** The button's name (e.g. "Chat actions"). */
  label?: string;
  /** The theme picker at the end (the top bar's menu only). */
  theme?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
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

  const onKey = (e: React.KeyboardEvent) => {
    const list = [...(menu.current?.querySelectorAll<HTMLButtonElement>("[role=menuitem], [role=menuitemradio]") ?? [])];
    const at = list.indexOf(document.activeElement as HTMLButtonElement);
    const go = (i: number) => list[(i + list.length) % list.length]?.focus();
    if (e.key === "ArrowDown") { e.preventDefault(); go(at + 1); }
    else if (e.key === "ArrowUp") { e.preventDefault(); go(at - 1); }
    else if (e.key === "Tab") setOpen(false);
  };

  return (
    <div className="header-menu" ref={root}>
      <button ref={button} disabled={disabled} className={trigger ? "btn primary icon-label" : "icon-btn more-btn"} aria-label={alert ? `${label} (something needs attention)` : label} title={trigger ? title : title ?? label} data-new={isNew || undefined} aria-haspopup="menu" aria-expanded={open}
        onClick={() => setOpen((v) => !v)}>
        {trigger ?? icon ?? <MoreIcon size={16} />}
        {alert && <span className="more-dot" aria-hidden />}
        {keyHint}
      </button>
      {open && !disabled && (
        <MenuSheet onClose={() => setOpen(false)}>
          <div className="inbox-menu header-menu-list" role="menu" ref={menu} onKeyDown={onKey}>
            {items.map((it) => (
              <Fragment key={it.label}>
                <button role="menuitem" className={`menu-item${it.danger ? " danger" : ""}`} title={it.title} onClick={() => { setOpen(false); it.onSelect(); }}>
                  <span className="menu-icon" aria-hidden>{it.icon}</span>
                  <span className="menu-label">{it.label}{it.sub && <small className="menu-sub">{it.sub}</small>}</span>
                  {it.badge}
                  {it.keys && <span className="menu-keys"><Keys keys={it.keys} /></span>}
                </button>
              </Fragment>
            ))}
            {theme && <ThemePicker />}
            {footer && <div className="menu-footer muted small">{footer}</div>}
          </div>
        </MenuSheet>
      )}
    </div>
  );
}
