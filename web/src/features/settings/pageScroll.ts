import { useLayoutEffect, type RefObject } from "react";
import { usePhone } from "../../hooks/usePhone";

/** Scope the saved place to one page and tab, even if React reuses its pane. */
export function usePageScroll(root: RefObject<HTMLElement>, page: string | null) {
  const phone = usePhone();
  useLayoutEffect(() => {
    const column = root.current?.closest<HTMLElement>(".app-col");
    if (!phone || !column || page === null) return;
    const media = window.matchMedia("(max-height: 480px)");
    if (media.matches) column.scrollTop = 0;
    return watchPageScroll(column, media);
  }, [root, phone, page]);
}

// At keyboard height styles.css gives the whole column the scroll, including notices above the page.
const panes = ".bset-pane, .tp-list:not([hidden]), .tp-side, .tp-single, .routine-list, .routine-content, .form.mcp:not([hidden]), .cx-body";

export function watchPageScroll(column: HTMLElement, media: MediaQueryList) {
  let short = media.matches;
  let pane: HTMLElement | null = null;
  let original = 0;
  let opening = 0;
  let position: number | undefined;
  // Measure against the column so changes to the header and notices count in both layouts.
  const offset = (el: HTMLElement) => el.getBoundingClientRect().top - column.getBoundingClientRect().top;
  const current = () => column.querySelector<HTMLElement>(panes);
  const scroll = (event: Event) => {
    // Chrome may deliver the old scroller's reset before the media query's change event.
    if (media.matches !== short) return;
    if (short) {
      if (event.target !== column || (position === undefined && column.scrollTop === opening)) return;
      pane = current();
      if (pane) position = offset(pane);
    } else if (event.target instanceof HTMLElement && event.target.matches(panes)) {
      pane = event.target;
      original = pane.scrollTop;
      position = offset(pane) - original;
    }
  };
  const change = () => {
    short = media.matches;
    const el = current();
    if (!el) return;
    if (el !== pane) {
      pane = el;
      original = 0;
      position = undefined;
    }
    if (short) {
      column.scrollTop = position === undefined ? 0 : column.scrollTop + offset(el) - position;
      const field = document.activeElement;
      if (field instanceof HTMLElement && el.contains(field) && field.matches("input, textarea, select, [contenteditable]")) {
        const box = field.getBoundingClientRect();
        const { top, bottom } = column.getBoundingClientRect();
        const limit = column.querySelector(".bset-foot, .phone-nav")?.getBoundingClientRect().top ?? bottom;
        // Leave room for the focus ring beside the sticky bar.
        const gap = parseFloat(getComputedStyle(column).getPropertyValue("--sp-3")) || 0;
        if (box.top < top + gap) column.scrollTop += Math.floor(box.top - top - gap);
        else if (box.bottom > limit - gap) column.scrollTop += Math.ceil(box.bottom - limit + gap);
      }
      // Ignore the scroll caused by revealing the field. Only a later scroll replaces the original place.
      opening = column.scrollTop;
      position = undefined;
    } else {
      el.scrollTop = position === undefined ? original : offset(el) - position;
      original = el.scrollTop;
      position = offset(el) - original;
    }
  };
  column.addEventListener("scroll", scroll, true);
  media.addEventListener("change", change);
  return () => {
    column.removeEventListener("scroll", scroll, true);
    media.removeEventListener("change", change);
  };
}
