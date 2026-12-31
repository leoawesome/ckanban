import { useLayoutEffect, useRef, useSyncExternalStore, type CSSProperties, type ReactNode } from "react";
import { planStack } from "./toastFit";
import { PHONE_QUERY } from "../hooks/usePhone";
import { CloseIcon } from "./icons";
import { KeyHint } from "./KeyHint";
import { reducedMotion } from "../lib/motion";
import { boardDown } from "../lib/boardDown";

type Tone = "info" | "ok" | "error";
interface Toast {
  id: number;
  text: ReactNode;
  tone: Tone;
  action?: { label: string; run: () => void };
  /** How long it stays (ms): the bar under an Undo shrinks over this time. */
  ms: number;
  /** A newer message with the same `same` takes this one's place (for a text with markup; plain text compares itself). */
  same?: string;
  /** About a tap or an edit that was lost: a new version waits until it is read (app/newVersion.ts). */
  always?: boolean;
  /** Fading out; removed after LEAVE_MS. */
  leaving?: boolean;
}

/** The fade-out before a toast is removed (matches `.toast.leaving` in styles.css). */
const LEAVE_MS = 120;

let toasts: Toast[] = [];
let nextId = 1;
const subs = new Set<() => void>();
const timers = new Map<number, ReturnType<typeof setTimeout>>();
// When each toast goes, and the time it had left while the pointer pauses it.
const deadlines = new Map<number, number>();
const paused = new Map<number, number>();
const emit = () => subs.forEach((f) => f());
let touch: { x: number; y: number } | null = null;

// Messages hidden because the stack can't fit (fitStack): their clocks stop until they show again.
const held = new Set<number>();

function forget(id: number) {
  clearTimeout(timers.get(id));
  timers.delete(id);
  deadlines.delete(id);
  paused.delete(id);
  held.delete(id);
}

export function dismissToast(id: number): void {
  if (outside) return outside.dismiss(id);
  const t = toasts.find((x) => x.id === id);
  if (!t || t.leaving) return;
  forget(id);
  if (reducedMotion()) {
    toasts = toasts.filter((x) => x.id !== id);
  } else {
    toasts = toasts.map((x) => (x.id === id ? { ...x, leaving: true } : x));
    timers.set(id, setTimeout(() => {
      timers.delete(id);
      toasts = toasts.filter((x) => x.id !== id);
      emit();
    }, LEAVE_MS));
  }
  emit();
}

function arm(id: number, ms: number) {
  clearTimeout(timers.get(id));
  deadlines.set(id, Date.now() + ms);
  timers.set(id, setTimeout(() => dismissToast(id), ms));
}

/** Hovering or focusing stops the clock (and the bar); leaving carries on with the time that was left. */
function pause(id: number) {
  if (paused.has(id) || !deadlines.has(id)) return;
  clearTimeout(timers.get(id));
  timers.delete(id);
  paused.set(id, Math.max(0, deadlines.get(id)! - Date.now()));
}
function resume(id: number) {
  const left = paused.get(id);
  if (left === undefined) return;
  paused.delete(id);
  arm(id, Math.max(left, 1000));
}

/**
 * The ids the stack hides right now. A hidden message's clock stops (no Undo runs out unseen); when it shows again it
 * gets its full time back, as its time-left bar starts over. Exported for the tests.
 */
export function holdHidden(ids: number[]) {
  for (const id of ids) {
    if (held.has(id) || !deadlines.has(id)) continue;
    clearTimeout(timers.get(id));
    timers.delete(id);
    deadlines.delete(id);
    paused.delete(id);
    held.add(id);
  }
  for (const id of [...held]) {
    if (ids.includes(id)) continue;
    held.delete(id);
    const t = toasts.find((x) => x.id === id);
    if (t && !t.leaving && t.ms > 0) arm(id, t.ms);
  }
}

/** Where the messages of a page in a frame show: on the page around it. */
export interface ToastHost { toast: typeof toast; dismiss: typeof dismissToast }
let outside: ToastHost | null = null;
/** In the frame: from now on every message goes to `host`. Null (tests): here again. */
export const showToastsOutside = (host: ToastHost | null) => { outside = host; };
/** On the page around a frame: takes its messages. `drop` removes those with a button, which can't work once the frame is gone. */
export function frameToasts(): { host: ToastHost; drop: () => void } {
  const mine = new Set<number>();
  return {
    host: {
      toast: (text, opts) => {
        const id = toast(text, opts);
        if (opts?.action) mine.add(id);
        return id;
      },
      dismiss: dismissToast,
    },
    drop: () => {
      for (const id of mine) dismissToast(id);
      mine.clear();
    },
  };
}

/** Small message at the bottom of the screen. Info goes after 4s, one with Undo after 8s; errors stay until closed. */
export function toast(text: ReactNode, opts: { tone?: Tone; action?: Toast["action"]; ms?: number; always?: boolean; quiet?: boolean; same?: string } = {}): number {
  if (outside) return outside.toast(text, opts);
  const tone = opts.tone ?? "info";
  // `quiet`: loading in the background failed. While the board isn't answering, its strip under the header says so once,
  // instead of an error per failed load. Everything else shows: nothing on the screen tells that a tap was lost.
  if (tone === "error" && opts.quiet && boardDown.state() !== "up") return 0;
  const id = nextId++;
  // 0 = stays until closed (errors, MASTER §9 Toasts).
  const ms = opts.ms ?? (tone === "error" ? 0 : opts.action ? 8000 : 4000);
  // Same text twice in a row (e.g. a retry that fails again): replace instead of stacking.
  const same = opts.same ?? (typeof text === "string" ? text : undefined);
  const replaced = toasts.filter((t) => same !== undefined && t.same === same);
  for (const t of replaced) forget(t.id);
  toasts = [...toasts.filter((t) => !replaced.includes(t)), { id, text, tone, action: opts.action, ms, same, always: opts.always }];
  // Three at most. The oldest one with a clock makes room first: one that stays until closed must not vanish unread.
  while (toasts.length > 3) {
    const out = toasts.find((t) => t.ms > 0 && t.id !== id) ?? toasts[0];
    forget(out.id);
    toasts = toasts.filter((t) => t !== out);
  }
  emit();
  if (ms > 0) arm(id, ms);
  return id;
}

/** The newest toast still showing an action (e.g. Undo): the one U runs. */
const newestWithAction = (list: Toast[]) => [...list].reverse().find((t) => t.action && !t.leaving);

/** U: run the newest toast's Undo and dismiss it. False when no toast offers one. */
export function undoLatest(): boolean {
  const t = newestWithAction(toasts);
  if (!t) return false;
  t.action!.run();
  dismissToast(t.id);
  return true;
}

/**
 * Always mounted, so screen readers hear a new toast (a live region added together with its text is often skipped):
 * the stack is a polite region, and errors are also spoken at once through the assertive region beside it.
 */
/**
 * Keeps the stack between the top bar and the window's bottom (or, on phones, between the top bar and the bottom tabs; pass 9:
 * three long Undo messages at 844x390 reached off the top of the screen). When it can't fit, every message is cut to
 * one line; if that still can't fit, the oldest hide behind a "+N more" line with their clocks stopped, and come back
 * as newer ones go. Works on the DOM before paint, so nothing flickers.
 */
function fitStack(stack: HTMLElement) {
  const items = [...stack.querySelectorAll<HTMLElement>(":scope > .toast")];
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
  const fromTop = window.matchMedia(PHONE_QUERY).matches && !document.querySelector(".overlay");
  if (!fromTop) liftOff(stack, false);
  if (items.length < 2) {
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
  if (fromTop) liftOff(stack, true);
}

/** Message boxes, and the bars with Save or a message's buttons. */
const keepClear = () => document.querySelectorAll<HTMLElement>(".chat-composer, .bset-foot, .msg-actions");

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

export function Toaster() {
  const list = useSyncExternalStore((f) => (subs.add(f), () => subs.delete(f)), () => toasts);
  const stack = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (stack.current) fitStack(stack.current);
  }, [list]);
  useLayoutEffect(() => {
    const refit = () => { if (stack.current) fitStack(stack.current); };
    window.addEventListener("resize", refit);
    return () => window.removeEventListener("resize", refit);
  }, []);
  // A message box grows and shrinks while someone types: a message above it follows.
  const some = list.length > 0;
  useLayoutEffect(() => {
    if (!some || typeof ResizeObserver !== "function") return;
    const watch = new ResizeObserver(() => { if (stack.current) fitStack(stack.current); });
    for (const el of keepClear()) watch.observe(el);
    return () => watch.disconnect();
  }, [some]);
  const keyed = newestWithAction(list);
  const errors = list.filter((t) => t.tone === "error" && !t.leaving);
  return (
    <>
      <div className="sr-only" aria-live="assertive" aria-atomic="true">{errors.length ? errors[errors.length - 1].text : null}</div>
      <div className="toaster" ref={stack} aria-live="polite" aria-relevant="additions text">
        {/* "+N more": hidden oldest messages wait here with their clocks stopped; fitStack fills it in. */}
        <div className="toast-more" hidden />
        {list.map((t) => (
          <div key={t.id} data-id={t.id} data-always={t.always && !t.leaving ? "" : undefined} className={`toast ${t.tone}${t.leaving ? " leaving" : ""}${t.action ? " has-life" : ""}`}
            onMouseEnter={() => pause(t.id)} onMouseLeave={(e) => { if (!e.currentTarget.contains(document.activeElement)) resume(t.id); }}
            onFocus={() => pause(t.id)} onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) resume(t.id); }}
            // Phone: swipe it up (or sideways) to dismiss.
            onTouchStart={(e) => { touch = { x: e.touches[0].clientX, y: e.touches[0].clientY }; }}
            onTouchEnd={(e) => {
              const p = e.changedTouches[0];
              if (touch && (touch.y - p.clientY > 24 || Math.abs(p.clientX - touch.x) > 60)) dismissToast(t.id);
              touch = null;
            }}>
            {/* An error is spoken by the assertive region above, so the polite stack doesn't say it twice. */}
            <span className="toast-text" aria-hidden={t.tone === "error" || undefined}>{t.text}</span>
            {t.action && (
              <button className="toast-action" onClick={() => { t.action!.run(); dismissToast(t.id); }} title={t === keyed ? `${t.action.label} (U)` : undefined}>
                {t.action.label}{t === keyed && <KeyHint keys="U" />}
              </button>
            )}
            <button className="icon-btn" aria-label="Dismiss" onClick={() => dismissToast(t.id)}><CloseIcon size={12} /></button>
            {/* How long Undo is still there: shrinks over the toast's life, stops while hovered. */}
            {t.action && t.ms > 0 && <span className="toast-life" aria-hidden style={{ "--life": `${t.ms}ms` } as CSSProperties} />}
          </div>
        ))}
      </div>
    </>
  );
}
