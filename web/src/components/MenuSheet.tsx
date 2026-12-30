import { useEffect, useRef, type ReactNode } from "react";
import { openBackEntry } from "../app/backEntry";
import { usePhone } from "../hooks/usePhone";
import { useAlertShuts } from "../lib/layers";
import { useBackdropClose, useSwipeClose } from "../lib/sheet";

/**
 * Wrap a dropdown menu so it opens as a bottom sheet on a phone: dimmed backdrop (a tap on it closes),
 * grip, full width, scrolls when tall (`.menu-sheet` in styles.css). Elsewhere the menu renders as is.
 * The backdrop closes it only when the press started and ended on it (a scroll that overshoots doesn't).
 * It draws a grip, so a swipe down on the sheet (not on its buttons) closes it too.
 * On a phone Back closes it and nothing else; a menu needs no Back code of its own. `onBack`: when Back should do more
 * than `onClose` (give focus back). An item that opens a page or a ticket does so in `afterBackSteps`, or the sheet's
 * step stays behind under it.
 * `on` false: never a sheet, also in a narrow window (a menu that opens under the mouse).
 * There a tapped alert closes it too, and only it: a form under a list keeps its words.
 * Rendered in place (not portaled), so the menu's own "click outside closes" checks keep treating the
 * sheet as inside.
 */
export function MenuSheet({ onClose, onBack = onClose, on = true, children }: { onClose: () => void; onBack?: () => void; on?: boolean; children: ReactNode }) {
  const phone = usePhone() && on;
  const wrap = useRef<HTMLDivElement>(null);
  // The sheet is the menu itself (the wrapper's only child): that is what slides down with the finger.
  const box = useRef<HTMLElement | null>(null);
  const swipe = useSwipeClose(box, onClose);
  const backdrop = useBackdropClose(onClose);
  useAlertShuts(onClose, phone);
  const goBack = useRef(onBack);
  goBack.current = onBack;
  useEffect(() => {
    if (!phone) return;
    // On rotation React runs this child effect before the window's under it. Registered after the commit, Back reaches
    // the menu first, even when both just became active.
    let gone = false;
    let close: (() => void) | undefined;
    queueMicrotask(() => { if (!gone) close = openBackEntry(() => goBack.current()); });
    return () => { gone = true; close?.(); };
  }, [phone]);
  if (!phone) return <>{children}</>;
  return (
    <div ref={wrap} className="sheet-wrap menu-sheet"
      onPointerDown={(e) => {
        backdrop.onPointerDown(e);
        const sheet = wrap.current?.firstElementChild as HTMLElement | null;
        box.current = sheet;
        if (sheet && e.target !== e.currentTarget && sheet.contains(e.target as Node)) swipe.onPointerDown(e);
      }}
      onPointerMove={swipe.onPointerMove} onPointerUp={swipe.onPointerUp} onPointerCancel={swipe.onPointerCancel}
      onClick={(e) => { if (e.target === e.currentTarget) { e.stopPropagation(); backdrop.onClick(e); } }}>
      {children}
    </div>
  );
}
