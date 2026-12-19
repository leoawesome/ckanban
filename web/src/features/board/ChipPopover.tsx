import { useBackEntry } from "../../app/backEntry";
import { usePhone } from "../../hooks/usePhone";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useLayer } from "../../lib/layers";
import { MenuSheet } from "../../components/MenuSheet";

const MENU_WIDTH = 360;

/**
 * A warning chip on a card (and in the ticket panel) whose click opens a small panel: a popover under the chip on a
 * computer, a bottom sheet on a phone. A press on the chip never opens the card. Used by "N lines to review"
 * (the same look as "Same files as N tickets", which has its own copy of this). `gone`: the warning went away while open (it closes). `focus`: the button to focus when it
 * opens (a CSS selector inside the panel; focus goes back to the chip when it closes).
 */
export function ChipPopover({ chipClass, chipTitle, chip, label, disabled, gone, focus, children }: {
  chipClass: string;
  chipTitle: string;
  chip: ReactNode;
  label: string;
  disabled?: boolean;
  gone?: boolean;
  focus?: string;
  children: (close: () => void) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const close = () => setOpen(false);
  useLayer(close, { active: open });
  useBackEntry(usePhone() && open, close);

  // Below the chip if it fits, else above, else as high as it fits (it scrolls inside).
  // Placed again when its content grows (a panel that loads its list after it opens).
  useLayoutEffect(() => {
    if (!open || !button.current || !menu.current) return;
    const place = () => {
      if (!button.current || !menu.current) return;
      const r = button.current.getBoundingClientRect();
      const width = Math.min(MENU_WIDTH, window.innerWidth - 16);
      const left = Math.max(8, Math.min(r.left, window.innerWidth - width - 8));
      const h = Math.min(menu.current.offsetHeight, window.innerHeight - 16);
      const top = r.bottom + 6 + h <= window.innerHeight - 8 ? r.bottom + 6
        : r.top - 6 - h >= 8 ? r.top - 6 - h
        : Math.max(8, window.innerHeight - 8 - h);
      setPos((p) => (p && p.top === top && p.left === left ? p : { top, left }));
    };
    place();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(place);
    ro.observe(menu.current);
    return () => ro.disconnect();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!button.current?.contains(e.target as Node) && !menu.current?.contains(e.target as Node)) close();
    };
    const onScroll = (e: Event) => {
      if (!menu.current?.contains(e.target as Node)) close();
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onScroll);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onScroll);
    };
  }, [open]);

  // Keyboard: focus moves into the panel when it opens, and back to the chip when it closes.
  useEffect(() => {
    if (!open) return;
    if (focus) menu.current?.querySelector<HTMLButtonElement>(focus)?.focus({ preventScroll: true });
    const chipEl = button.current;
    return () => { if (!document.activeElement || document.activeElement === document.body || menu.current?.contains(document.activeElement)) chipEl?.focus({ preventScroll: true }); };
  }, [open]);

  useEffect(() => { if (gone) setOpen(false); }, [gone]);
  if (gone) return null;
  return (
    <>
      <button ref={button} type="button" className={`badge ${chipClass}`} aria-haspopup="dialog" aria-expanded={open} disabled={disabled}
        title={chipTitle} onClick={(e) => { e.stopPropagation(); setOpen((o) => !o); }} onKeyDown={(e) => e.stopPropagation()}>
        {chip}
      </button>
      {open && createPortal(
        <MenuSheet onClose={close}>
          <div className="same-files-menu" role="dialog" aria-label={label} ref={menu} onClick={(e) => e.stopPropagation()}
            style={pos ? { top: pos.top, left: pos.left } : { visibility: "hidden" }}>
            {children(close)}
          </div>
        </MenuSheet>,
        document.body,
      )}
    </>
  );
}
