import { planStack } from "./toastFit";
import { PHONE_QUERY } from "../hooks/usePhone";

/**
 * Keeps the stack between the top bar and the window's bottom (or, on phones, between the top bar and the bottom tabs; pass 9:
 * three long Undo messages at 844x390 reached off the top of the screen). When it can't fit, every message is cut to
 * one line; if that still can't fit, the oldest hide behind a "+N more" line with their clocks stopped, and come back
 * as newer ones go. Works on the DOM before paint, so nothing flickers.
 */
export function fitStack(stack: HTMLElement, holdHidden: (ids: number[]) => void) {
  let items = [...stack.querySelectorAll<HTMLElement>(":scope > .toast")];
  // Treat the group as the newest item for fitting, even though it comes first on screen.
  const group = stack.querySelector<HTMLElement>(".toast-undos");
  const older = group?.querySelector<HTMLElement>(".toast-older");
  if (older) {
    older.style.maxHeight = "0px";
    older.style.overflowY = "hidden";
  }
  if (group) items.push(group);
  stack.style.top = stack.style.bottom = "";
  const more = stack.querySelector<HTMLElement>(":scope > .toast-more");
  for (const el of items) el.classList.remove("toast-hidden");
  stack.classList.remove("compact");
  if (more) more.hidden = false;
  const moreHeight = more?.offsetHeight ?? 0;
  if (more) more.hidden = true;
  if (!items.length) return holdHidden([]);
  // Phones put the stack under the top bar, except over a dialog or sheet, where it sits at the bottom (styles.css).
  // (Computed top and bottom are both resolved to pixels for a fixed box, so they can't tell which edge is set.)
  const fromTop = window.matchMedia(PHONE_QUERY).matches && !document.querySelector(".overlay, .sheet-wrap");
  if (!fromTop) liftOff(stack, false);
  if (!older && items.length < 2) {
    if (fromTop) liftOff(stack, true);
    return holdHidden([]);
  }
  const box = stack.getBoundingClientRect();
  const style = getComputedStyle(stack);
  const gap = parseFloat(style.rowGap) || 0;
  const edge = (sel: string) => {
    const el = document.querySelector(sel);
    return el && el.getClientRects().length ? el.getBoundingClientRect() : null;
  };
  let room: number;
  if (!fromTop) {
    // Anchored at the bottom (computers): it grows upward, up to the top bar.
    const bar = edge(".app > .topbar");
    room = box.bottom - (bar ? bar.bottom : 0) - gap;
  } else {
    // Anchored at the top (phones): it grows downward, down to the bottom tabs.
    const tabs = edge(".phone-nav");
    room = (tabs ? tabs.top : window.innerHeight) - box.top - gap;
  }
  if (!fromTop && window.matchMedia(PHONE_QUERY).matches) items = items.filter(el => el.dataset.newest);
  const { compact, hide } = planStack((cut) => {
    stack.classList.toggle("compact", cut);
    return items.map((el) => el.offsetHeight);
  }, room, gap, moreHeight);
  stack.classList.toggle("compact", compact);
  for (const el of items.slice(0, hide)) el.classList.add("toast-hidden");
  if (more) {
    more.hidden = !hide;
    more.textContent = hide ? `+${hide} more · ${hide === 1 ? "shows" : "show"} when one closes` : "";
  }
  holdHidden(items.slice(0, hide).map((el) => Number(el.dataset.id)));
  if (older) {
    const free = room - stack.getBoundingClientRect().height;
    older.style.maxHeight = Math.max(0, free) + "px";
    // Avoid clipping shadows and focus rings when the entire list fits.
    older.style.overflowY = older.scrollHeight > Math.floor(free) ? "auto" : "visible";
  }
  if (fromTop) liftOff(stack, true);
}

/** Message boxes, and the bars with Save or a message's buttons. */
export const keepClear = () => document.querySelectorAll<HTMLElement>(".chat-composer, .bset-foot, .msg-actions");

/** Not behind a dialog or an open ticket: the topmost thing at its middle, but for the messages themselves, is the box. */
function inSight(el: HTMLElement, box: DOMRect, stack: HTMLElement) {
  const top = document.elementsFromPoint((box.left + box.right) / 2, (box.top + box.bottom) / 2).find((x) => !stack.contains(x));
  return !!top && el.contains(top);
}

/** A stack that would lie on one of them goes just above it, so it never covers what is being typed, Send or Save. */
function liftOff(stack: HTMLElement, fromTop: boolean) {
  const gap = parseFloat(getComputedStyle(stack).rowGap) || 0;
  for (const el of keepClear()) {
    if (!el.getClientRects().length) continue;
    const box = el.getBoundingClientRect();
    const at = stack.getBoundingClientRect();
    if (at.right <= box.left || at.left >= box.right || at.bottom <= box.top || at.top >= box.bottom || !inSight(el, box, stack)) continue;
    if (fromTop) stack.style.top = `${Math.max(gap, box.top - gap - at.height)}px`;
    else stack.style.bottom = `${window.innerHeight - box.top + gap}px`;
  }
}
