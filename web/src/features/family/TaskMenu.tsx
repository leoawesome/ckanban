import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { MoreIcon } from "../../components/icons";
import { MenuSheet } from "../../components/MenuSheet";
import { useLayer } from "../../lib/layers";

/**
 * The ⋯ at the right of a Tasks row: Show on board, and Make it its own work for a task. A small menu on the desktop,
 * a bottom sheet on a phone. `ownWork.off` is why it can't be picked now: it stays in the menu with that reason.
 */
export function TaskMenu({ title, shown, showHint, busy, onShow, ownWork }: {
  title: string; shown: boolean; showHint: string; busy: boolean; onShow: (on: boolean) => void;
  ownWork?: { hint: string; off?: string; run: () => void };
}) {
  const [open, setOpen] = useState(false);
  // Opens upward when the panel has no room for it below, as on the last row.
  const [up, setUp] = useState(false);
  const root = useRef<HTMLSpanElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const close = () => {
    setOpen(false);
    button.current?.focus({ preventScroll: true });
  };
  useLayer(close, { active: open });
  useLayoutEffect(() => {
    if (!open) return setUp(false);
    const m = menu.current!;
    m.querySelector<HTMLButtonElement>("button")?.focus({ preventScroll: true });
    if (m.closest(".menu-sheet")) return;
    let limit = window.innerHeight;
    for (let p = m.parentElement; p; p = p.parentElement) {
      if (/auto|scroll|hidden/.test(getComputedStyle(p).overflowY)) limit = Math.min(limit, p.getBoundingClientRect().bottom);
    }
    const box = m.getBoundingClientRect();
    if (box.bottom > limit && root.current!.getBoundingClientRect().top > box.height) setUp(true);
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Tab") return setOpen(false);
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const list = [...menu.current!.querySelectorAll<HTMLButtonElement>("button")];
    const at = list.indexOf(document.activeElement as HTMLButtonElement);
    list[(at + (e.key === "ArrowDown" ? 1 : -1) + list.length) % list.length]?.focus();
  };
  const off = ownWork?.off;
  return (
    <span className="row-more" ref={root}>
      <button ref={button} type="button" className="btn ghost row-more-btn" aria-haspopup="menu" aria-expanded={open} aria-label={`More for ${title}`}
        onClick={() => (open ? close() : setOpen(true))}>
        <MoreIcon size={16} />
      </button>
      {open && (
        <MenuSheet onClose={close}>
          <div className={`inbox-menu row-more-menu${up ? " up" : ""}`} role="menu" aria-label={`More for ${title}`} ref={menu} onKeyDown={onKey}>
            <button type="button" role="menuitemcheckbox" aria-checked={shown} aria-disabled={busy || undefined} className="menu-item"
              onClick={() => { if (busy) return; close(); onShow(!shown); }}>
              <span className="menu-label">Show on board<small className="menu-sub">{showHint}</small></span>
              <span className={`tm-switch${shown ? " on" : ""}`} aria-hidden />
            </button>
            {ownWork && (
              <button type="button" role="menuitem" aria-disabled={busy || !!off || undefined} className="menu-item"
                onClick={() => { if (busy || off) return; close(); ownWork.run(); }}>
                <span className="menu-label">Make it its own work<small className="menu-sub">{off ?? ownWork.hint}</small></span>
              </button>
            )}
          </div>
        </MenuSheet>
      )}
    </span>
  );
}
