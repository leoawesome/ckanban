import { useEffect, useRef, type RefObject } from "react";
import { inDock, isTyping } from "../../app/keynav";
import { anyLayerOpen } from "../../lib/layers";
import { focusStop, inboxStops, stepStop, stopOf } from "./inboxStops";

/**
 * The Inbox page's keys on a computer (`on`), wherever on the page the keyboard is: ↑↓, Home and End go through urgent
 * cards and rows, Esc shows the board (`onLeave`). D, S and Enter belong to the row that has the keyboard.
 * `focusRequest` (I and ⌘K's Open Inbox): the first stop gets the keyboard once the page is `settled` (nothing loads any
 * more), then `onFocusTaken` ends the request, also when the Inbox is empty: what comes later doesn't grab the keyboard.
 * After Snooze or Mark done, by key or click, the card or row that moved up into the place gets it.
 */
export function useInboxKeys(page: RefObject<HTMLElement | null>, { on, settled, focusRequest, onFocusTaken, onLeave }: {
  on: boolean;
  settled: boolean;
  focusRequest?: number;
  onFocusTaken?: () => void;
  onLeave?: () => void;
}) {
  const leave = useRef(onLeave);
  leave.current = onLeave;
  const taken = useRef(onFocusTaken);
  taken.current = onFocusTaken;
  // Left before it had loaded: the next opening, perhaps by mouse, is a new one.
  useEffect(() => () => taken.current?.(), []);
  /** The card or row whose button, D or S was pressed last, and its place in the list. */
  const acted = useRef<{ el: Element; at: number } | null>(null);

  useEffect(() => {
    if (!on) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      // An open menu, window or ticket has the keys; so do a field, the panels and the AI chats.
      if (isTyping(e) || inDock(e) || anyLayerOpen() || document.querySelector(".overlay")) return;
      if (e.key === "Escape") {
        e.preventDefault();
        if (!e.repeat) leave.current?.();
        return;
      }
      const stops = inboxStops(page.current);
      const to = stepStop(e.key, stopOf(stops, document.activeElement));
      if (to === null || !stops.length) return;
      e.preventDefault();
      focusStop(stops, to);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [on]);

  // Before the press acts: afterwards the row may be gone.
  useEffect(() => {
    const el = page.current;
    if (!on || !el) return;
    const note = (e: Event) => {
      if (e instanceof KeyboardEvent && (e.repeat || !/^[ds]$/i.test(e.key))) return;
      const pressed = e.target as Element;
      const place = pressed.closest(".urgent-row, .inbox-entry, .inbox-older-head");
      if (!place) return;
      const stops = inboxStops(el);
      // A click on the row itself opens its ticket.
      if (e.type === "click" && stops.some((x) => x.contains(pressed))) return;
      acted.current = { el: place, at: stopOf(stops, place.querySelector("button")) };
    };
    el.addEventListener("click", note, true);
    el.addEventListener("keydown", note, true);
    return () => { el.removeEventListener("click", note, true); el.removeEventListener("keydown", note, true); };
  }, [on]);

  useEffect(() => {
    if (!on) return;
    const stops = inboxStops(page.current);
    if (focusRequest && settled) {
      if (!anyLayerOpen()) focusStop(stops, 0);
      taken.current?.();
      return;
    }
    const was = acted.current;
    if (!was || was.at < 0 || was.el.isConnected) return;
    acted.current = null;
    // Only when the keyboard went with the row: not away from a field, a window or a note's Undo.
    const now = document.activeElement;
    if ((!now || now === document.body) && !anyLayerOpen()) focusStop(stops, Math.min(was.at, stops.length - 1));
  });
}
