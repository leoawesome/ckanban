import { useEffect, useRef, type RefObject } from "react";
import { flushSync } from "react-dom";
import { ALERT_OPENS } from "./alertOpens";

/**
 * One stack for everything Esc can close (panel, dialogs, menus). Esc only closes the topmost
 * layer, so a confirm on top of a dialog on top of the ticket panel closes one at a time.
 */
/** `order`: when it opened (the page draws an outer panel before what is inside it). */
type Layer = { order: number; close: () => void; skipInInputs: boolean; base: boolean; escapeOnly: boolean; underSearch: boolean };
const stack: Layer[] = [];
let bound = false;
let opened = 0;

function onKey(e: KeyboardEvent) {
  if (e.key !== "Escape" || e.isComposing || !stack.length) return;
  // Esc leaves a video's full screen (videoPlayer.ts); what is open behind it stays.
  if (document.fullscreenElement) return;
  const top = stack[stack.length - 1];
  const target = e.target as HTMLElement | null;
  if (top.skipInInputs && target?.closest?.("input, textarea, [contenteditable='true']")) return;
  // Esc in the side panels belongs to them (SidePanels.tsx), and in the AI chat window to it (FloatingChats.tsx), not
  // to the ticket panel; a card picked up on the board (Space) drops it.
  if (top.base && target?.closest?.(".side-panels, .ai-chat, .sortable-card[aria-pressed='true']")) return;
  e.preventDefault();
  e.stopPropagation();
  top.close();
}

/**
 * Returns isTop(): true while this layer is the topmost one (nothing opened above it).
 * `base`: the ticket panel, which the board's own keys (⌘K, ⌘B, N, ?, B) may open things over.
 * `escapeOnly`: inline confirmation. Leave other shortcuts with the surrounding panel.
 * `underSearch`: a page of its own look (a ticket over the whole window) that ⌘K may open the search over, but no other key.
 * A layer drawn together with one inside it lies under that one: a page opened at a ticket with a task's panel in it.
 * `under`: joins at the bottom of the stack, so whatever opens later or earlier closes first.
 */
export function useLayer(onEscape: () => void, opts: { active?: boolean; skipInInputs?: boolean; base?: boolean; under?: boolean; escapeOnly?: boolean; underSearch?: boolean } = {}) {
  const fn = useRef(onEscape);
  fn.current = onEscape;
  const mine = useRef<Layer | null>(null);
  const active = opts.active ?? true;
  // Counted while drawing, not in the effect: React runs the effects of what is inside first.
  const order = useRef(0);
  if (!active) order.current = 0;
  else if (!order.current) order.current = ++opened;
  useEffect(() => {
    if (!active) return;
    if (!bound) {
      window.addEventListener("keydown", onKey, true);
      bound = true;
    }
    const layer: Layer = { order: opts.under ? 0 : order.current, close: () => fn.current(), skipInInputs: !!opts.skipInInputs, base: !!opts.base, escapeOnly: !!opts.escapeOnly, underSearch: !!opts.underSearch };
    if (opts.under) stack.unshift(layer);
    else {
      const above = stack.findIndex((l) => l.order > layer.order);
      stack.splice(above < 0 ? stack.length : above, 0, layer);
    }
    mine.current = layer;
    return () => {
      const i = stack.indexOf(layer);
      if (i >= 0) stack.splice(i, 1);
      mine.current = null;
    };
  }, [active, opts.skipInInputs, opts.base, opts.under, opts.escapeOnly, opts.underSearch]);
  return () => !!mine.current && stack.findLast(l => !l.escapeOnly || l === mine.current) === mine.current;
}

/**
 * What was opened to pick something (a menu, a sheet, the search over all boards, the phone's Terminal or Files) closes for
 * a tapped alert, whose page would open under it. At once: the alert then waits for its Back step to go (push.ts).
 */
export function useAlertShuts(onClose: () => void, active = true) {
  const fn = useRef(onClose);
  fn.current = onClose;
  useEffect(() => {
    if (!active) return;
    const close = () => flushSync(() => fn.current());
    window.addEventListener(ALERT_OPENS, close);
    return () => window.removeEventListener(ALERT_OPENS, close);
  }, [active]);
}

/** True while any panel, dialog or menu is open (board shortcuts stay quiet then). */
export function anyLayerOpen(): boolean {
  return stack.length > 0;
}

/** Nothing is open but the ticket panel (or nothing at all): ⌘K, ⌘B, N, ? and B may open their dialog on top. */
export function onlyBaseLayers(): boolean {
  return stack.every((l) => l.base || l.escapeOnly);
}

/** ⌘K may open the search: `onlyBaseLayers`, or a ticket over the whole window. */
export function searchMayOpen(): boolean {
  return stack.every((l) => l.base || l.escapeOnly || l.underSearch);
}

const FOCUSABLE = "a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex='-1'])";

function focusables(el: HTMLElement): HTMLElement[] {
  return [...el.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((x) => x.offsetParent !== null || x === document.activeElement);
}

/** What holds the keyboard now, the one on top last. `order` as in `Layer`: a task's panel lies over the ticket it opened with. */
const traps: { el: HTMLElement; order: number }[] = [];

/**
 * Keeps Tab inside `ref`, focuses it on open (unless something inside already has focus) and gives focus back on close,
 * unless a window that opened meanwhile has it.
 * `focusContainer`: focus the container itself, not its first control (e.g. so Esc still closes the panel).
 * `isTop` (from `useLayer`): it leaves the focus with what opened together with it and lies above it, such as a task's
 * panel opened by its link. When that closes, the focus comes here.
 */
export function useFocusTrap(ref: RefObject<HTMLElement | null>, focusContainer = false, isTop?: () => boolean) {
  // What had focus when this opened, read on the first render: by the time effects run, an autoFocus field inside
  // has already taken focus, and giving focus back to that (now gone) field would leave it nowhere.
  const opener = useRef<HTMLElement | null | undefined>(undefined);
  if (opener.current === undefined) opener.current = typeof document === "undefined" ? null : (document.activeElement as HTMLElement | null);
  const order = useRef(0);
  if (!order.current) order.current = ++opened;
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const prev = opener.current && !el.contains(opener.current) ? opener.current : null;
    const trap = { el, order: order.current };
    const above = traps.findIndex((t) => t.order > trap.order);
    traps.splice(above < 0 ? traps.length : above, 0, trap);
    if (!el.contains(document.activeElement) && (!isTop || isTop())) {
      const first = focusContainer ? null : focusables(el).find((x) => !x.classList.contains("icon-btn"));
      (first ?? el).focus({ preventScroll: true });
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Tab" || e.defaultPrevented) return;
      // The ticket beside the chat (app/ticketFrame.ts) is a part of the page around it: Tab goes on there.
      if (document.documentElement.hasAttribute("data-in-ticket-frame") && el.matches(".drawer-wrap > .panel")) return;
      const f = focusables(el);
      if (!f.length) return;
      const first = f[0];
      const last = f[f.length - 1];
      const at = document.activeElement;
      if (e.shiftKey && (at === first || !el.contains(at))) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (at === last || !el.contains(at))) {
        e.preventDefault();
        first.focus();
      } else {
        // Safari's Tab skips buttons, so it can leave from a control before the last one.
        requestAnimationFrame(() => {
          if (traps.at(-1) === trap && !el.contains(document.activeElement)) (e.shiftKey ? last : first).focus();
        });
      }
    };
    el.addEventListener("keydown", onKey);
    return () => {
      el.removeEventListener("keydown", onKey);
      traps.splice(traps.indexOf(trap), 1);
      // Opened by a link, nothing had focus before: it goes to what is still open below, if anything. The same when what
      // opened it is gone (a menu's item), unless something took the focus meanwhile.
      const lost = !!prev && !prev.isConnected && (!document.activeElement || document.activeElement === document.body);
      const to = prev === document.body || lost ? traps.at(-1)?.el : prev;
      // What opened while this one slid away keeps the keyboard.
      const kept = traps.some((t) => !t.el.contains(to ?? null) && t.el.contains(document.activeElement));
      if (to?.isConnected && !kept) to.focus({ preventScroll: true });
    };
  }, []);
}
