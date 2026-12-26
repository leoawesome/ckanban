/** On what is being scrolled, for a moment longer: its thin scroll bar shows (styles.css, "Quiet scroll bars"). */
export const SCROLLING = "data-scrolling";
/** On what has the mouse on its scroll bar: the bar is wider and has its track. */
export const ON_BAR = "data-on-bar";
/** On the page: its user works with the keyboard, since the last click. */
export const KEYS = "data-keys";
/** On what isn't at its top: the line under the head above it shows. */
export const MOVED = "data-moved";
const REST_MS = 900;

/** The mouse is on `el`'s vertical scroll bar: only the scroller itself, never what is in it, is under the mouse there. */
const onBar = (el: Element, x: number) => {
  if (el.scrollHeight <= el.clientHeight || (el as HTMLElement).offsetWidth <= el.clientWidth) return false;
  // clientLeft counts the room kept at the left edge too, so this is where the content ends.
  return x >= el.getBoundingClientRect().left + el.clientLeft + el.clientWidth;
};

/**
 * Marks what scrolls on this page, the bar under the mouse, and whether the keyboard is in use; the rest is the style
 * sheet's. A log that follows a growing reply at its end isn't marked: nobody scrolls it, and the bar would show as long as
 * the reply is written.
 */
export function watchScrolling(): () => void {
  const timers = new Map<Element, ReturnType<typeof setTimeout>>();
  const rest = (el: Element) => { timers.delete(el); el.removeAttribute(SCROLLING); };
  const onScroll = (e: Event) => {
    const el = e.target;
    if (!(el instanceof Element)) return;
    const moved = el.scrollTop > 0;
    if (el.hasAttribute(MOVED) !== moved) el.toggleAttribute(MOVED, moved);
    if (el.scrollHeight - el.clientHeight - el.scrollTop < 2) return;
    clearTimeout(timers.get(el));
    timers.set(el, setTimeout(rest, REST_MS, el));
    if (!el.hasAttribute(SCROLLING)) el.setAttribute(SCROLLING, "");
  };
  let bar: Element | null = null;
  const setBar = (el: Element | null) => {
    if (el === bar) return;
    bar?.removeAttribute(ON_BAR);
    el?.setAttribute(ON_BAR, "");
    bar = el;
  };
  const onMove = (e: MouseEvent) => {
    // Dragged, it stays wide wherever the mouse goes.
    if (bar && e.buttons) return;
    setBar(e.target instanceof Element && onBar(e.target, e.clientX) ? e.target : null);
  };
  const onLeave = (e: MouseEvent) => { if (!e.relatedTarget && !e.buttons) setBar(null); };
  const root = document.documentElement;
  const onKey = () => { if (!root.hasAttribute(KEYS)) root.setAttribute(KEYS, ""); };
  const onPress = () => root.removeAttribute(KEYS);
  document.addEventListener("keydown", onKey, { capture: true, passive: true });
  document.addEventListener("pointerdown", onPress, { capture: true, passive: true });
  document.addEventListener("mousemove", onMove, { passive: true });
  document.addEventListener("mouseout", onLeave, { passive: true });
  document.addEventListener("scroll", onScroll, { capture: true, passive: true });
  return () => {
    setBar(null);
    onPress();
    document.removeEventListener("keydown", onKey, { capture: true });
    document.removeEventListener("pointerdown", onPress, { capture: true });
    document.removeEventListener("mousemove", onMove);
    document.removeEventListener("mouseout", onLeave);
    document.removeEventListener("scroll", onScroll, { capture: true });
    for (const [el, timer] of timers) { clearTimeout(timer); rest(el); }
  };
}
