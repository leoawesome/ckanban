import { useEffect, useState, type RefObject } from "react";
import { isUserScroll, NO_INPUT, shrinkStep, type ShrinkState } from "./shrinkStep";

// A desk resize can scroll the log even just after touch or wheel input.
// Ignore only that exact destination, never the reader's next movement.
const deskScroll = new WeakMap<HTMLElement, number>();
export function scrollForDesk(log: HTMLElement, top: number) {
  log.scrollTop = top;
  deskScroll.set(log, log.scrollTop);
}

/** The feed whose scrolling shrinks the ticket header: the chat log. */
const FEEDS = ".chat-log";
/** A scroll counts as the user's when it follows their input by this long (ms). */
const INPUT_MS = 600;
/** After a change, scrolls are ignored this long (ms): the feed resizes while the header animates. */
const SETTLE_MS = 320;

/**
 * On phones the ticket header folds its status pill row away while the user scrolls the chat down inside `root`
 * (the tab row always stays), and the row comes back when they scroll up or reach the top. Off (full header) when `enabled` is false; a new `view` (another
 * tab) starts full again.
 */
export function useShrinkHeader(root: RefObject<HTMLElement | null>, enabled: boolean, view?: string): boolean {
  const [slim, setSlim] = useState(false);
  useEffect(() => {
    setSlim(false);
    const el = root.current;
    if (!enabled || !el) return;
    let state: ShrinkState = { slim: false, down: 0, up: 0 };
    // No input yet: the chat's own jump to the bottom right after load must not count as the user scrolling.
    let inputAt = NO_INPUT;
    let settleUntil = 0;
    const last = new WeakMap<Element, number>();
    // Typing in (or tapping) a box or its buttons isn't scrolling: the chat following a growing box, a warning opening in
    // it (Send on an old chat) or the keyboard mustn't fold the header.
    const input = (e: Event) => {
      if ((e.type === "keydown" || e.type === "pointerdown") && (e.target as HTMLElement | null)?.closest?.("textarea, input, [contenteditable], .composer")) return;
      inputAt = performance.now();
    };
    const onScroll = (e: Event) => {
      const t = e.target;
      if (!(t instanceof HTMLElement) || !t.matches(FEEDS)) return;
      const y = t.scrollTop;
      const dy = y - (last.get(t) ?? y);
      last.set(t, y);
      const adjusted = deskScroll.get(t);
      deskScroll.delete(t);
      if (adjusted === y) return;
      const now = performance.now();
      const next = shrinkStep(state, { y, dy, user: isUserScroll(now, inputAt, settleUntil, INPUT_MS) });
      if (next.slim !== state.slim) {
        settleUntil = now + SETTLE_MS;
        setSlim(next.slim);
      }
      state = next;
    };
    const opts = { capture: true, passive: true };
    const inputs = ["wheel", "touchmove", "keydown", "pointerdown"] as const;
    for (const k of inputs) el.addEventListener(k, input, opts);
    el.addEventListener("scroll", onScroll, opts);
    return () => {
      for (const k of inputs) el.removeEventListener(k, input, opts);
      el.removeEventListener("scroll", onScroll, opts);
    };
  }, [enabled, root, view]);
  return enabled && slim;
}
