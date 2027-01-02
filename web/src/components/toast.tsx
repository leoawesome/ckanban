import { useLayoutEffect, useRef, useState, isValidElement, useSyncExternalStore, type CSSProperties, type ReactNode } from "react";
import { fitStack, keepClear } from "./toastLayout";
import { folds, toastOrder } from "./toastOrder";
import { PHONE_QUERY, usePhone } from "../hooks/usePhone";
import { CloseIcon, ChevronDownIcon, ChevronUpIcon } from "./icons";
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
  const limited = typeof window !== "undefined" && window.matchMedia?.(PHONE_QUERY).matches ? toasts.filter(t => !folds(t)) : [...toasts];
  while (limited.length > 3) {
    const out = limited.find(t => t.ms > 0 && t.id !== id) ?? limited[0];
    limited.splice(limited.indexOf(out), 1);
    forget(out.id);
    toasts = toasts.filter((t) => t !== out);
  }
  if (ms > 0) arm(id, ms);
  emit();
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

function words(node: ReactNode): string {
  if (Array.isArray(node)) return node.map(words).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) return words(node.props.children);
  return typeof node === "string" || typeof node === "number" ? String(node) : "";
}

// Restart the animation at the real elapsed time when a folded row appears or resumes.
function syncClock(el: HTMLElement | null, t: Toast, stop: boolean) {
  if (stop) pause(t.id);
  else resume(t.id);
  const bar = el?.querySelector<HTMLElement>(".toast-life");
  if (!bar) return;
  if (bar.style.animationDelay && bar.classList.contains("paused") === stop) return;
  const left = paused.get(t.id) ?? ((deadlines.get(t.id) ?? Date.now()) - Date.now());
  bar.style.animationDelay = Math.min(0, left - t.ms) + "ms";
  bar.getAnimations?.().forEach(a => { a.currentTime = 0; });
  bar.classList.toggle("paused", stop);
}

export function Toaster({ page }: { page?: string } = {}) {
  const list = useSyncExternalStore((f) => (subs.add(f), () => subs.delete(f)), () => toasts);
  const phone = usePhone();
  const { undos, others, newest } = toastOrder(list, phone);
  const stack = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [closing, setClosing] = useState(false);
  const open = expanded && undos.length > 1;
  const keyed = newestWithAction(list);
  const previous = useRef<number[]>([]);
  const guard = useRef(new Map<number, number>());
  const tapped = useRef<EventTarget | null>(null);
  const focusNext = useRef<number | null>(null);

  function close() {
    setExpanded(false);
    setClosing(!reducedMotion());
  }
  useLayoutEffect(() => {
    if (!open) setExpanded(false);
    if (!closing) return;
    const timer = setTimeout(() => setClosing(false), LEAVE_MS);
    return () => clearTimeout(timer);
  }, [open, closing]);
  useLayoutEffect(() => setExpanded(false), [page]);
  useLayoutEffect(() => {
    if (!open) return;
    const away = (e: Event) => { if (!stack.current?.contains(e.target as Node)) close(); };
    const escape = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      if (stack.current?.contains(document.activeElement)) stack.current.querySelector<HTMLButtonElement>(".toast-count")?.focus();
      close();
    };
    window.addEventListener("pointerdown", away, true);
    window.addEventListener("keydown", escape, true);
    window.addEventListener("popstate", close);
    return () => {
      window.removeEventListener("pointerdown", away, true);
      window.removeEventListener("keydown", escape, true);
      window.removeEventListener("popstate", close);
    };
  }, [open]);

  useLayoutEffect(() => {
    const el = stack.current!;
    const old = previous.current;
    const ids = undos.map(t => t.id);
    const now = Date.now();
    // A second tap at the same position must not operate on the ticket that moved there.
    const guarded = new Map<number, number>();
    ids.forEach((id, i) => {
      if (old[i] && old[i] !== id) guarded.set(id, now + 400);
      else if (guard.current.has(id)) guarded.set(id, guard.current.get(id)!);
    });
    guard.current = guarded;
    previous.current = ids;
    if (!phone) old.forEach(resume);
    fitStack(el, holdHidden);
    const rows = el.querySelectorAll<HTMLElement>(".toast-undos .toast");
    if (focusNext.current !== null) {
      rows[Math.min(rows.length - 1, focusNext.current)]?.querySelector<HTMLButtonElement>(".toast-action")?.focus();
      focusNext.current = null;
    }
    undos.forEach((t, i) => syncClock(rows[i], t, open || (i === 0 && document.activeElement !== tapped.current && !!rows[i]?.querySelector(":focus-visible"))));
  }, [list, phone, open, closing]);
  const some = list.length > 0;
  useLayoutEffect(() => {
    if (!some) return;
    const refit = () => { if (stack.current) fitStack(stack.current, holdHidden); };
    window.addEventListener("resize", refit);
    const watch = typeof ResizeObserver === "function" ? new ResizeObserver(refit) : null;
    for (const el of keepClear()) watch?.observe(el);
    if (phone && stack.current) watch?.observe(stack.current);
    return () => { watch?.disconnect(); window.removeEventListener("resize", refit); };
  }, [some, phone]);

  function row(t: Toast, index = -1) {
    const grouped = index >= 0;
    const toggle = index === 0 && undos.length > 1;
    const Chevron = open ? ChevronUpIcon : ChevronDownIcon;
    function remove(keyboard: boolean) {
      if (grouped && keyboard) focusNext.current = index;
      dismissToast(t.id);
    }
    return (
      <div key={t.id} data-id={t.id} data-newest={t.id === newest || undefined}
        data-always={t.always && !t.leaving ? "" : undefined}
        className={`toast ${t.tone}${t.leaving ? " leaving" : ""}${t.action ? " has-life" : ""}`}
        onClickCapture={e => {
          if (e.detail && Date.now() < (guard.current.get(t.id) ?? 0)) e.stopPropagation();
        }}
        onMouseEnter={() => { if (!grouped) pause(t.id); }}
        onMouseLeave={e => { if (!grouped && !e.currentTarget.contains(document.activeElement)) resume(t.id); }}
        onFocus={e => {
          tapped.current = null;
          if (!grouped) pause(t.id);
          else if (e.target.matches(":focus-visible")) syncClock(e.currentTarget, t, true);
        }}
        onBlur={e => {
          if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
          if (!grouped) resume(t.id);
          else if (!open) syncClock(e.currentTarget, t, false);
        }}
        onTouchStart={e => { touch = { x: e.touches[0].clientX, y: e.touches[0].clientY }; }}
        onTouchEnd={e => {
          const p = e.changedTouches[0];
          if (touch) {
            const dx = Math.abs(p.clientX - touch.x), dy = touch.y - p.clientY;
            if ((!open && dy > 24) || (dx > 60 && (!open || dx > Math.abs(dy)))) dismissToast(t.id);
          }
          touch = null;
        }}>
        <span className="toast-text" aria-hidden={!phone && t.tone === "error" || undefined}>{t.text}</span>
        {t.action && (
          <button className="toast-action" onClick={e => { t.action!.run(); remove(!e.detail); }}
            aria-label={phone && t.action.label === "Undo" ? "Undo: " + words(t.text) : undefined}
            title={t === keyed ? `${t.action.label} (U)` : undefined}>
            {t.action.label}{t === keyed && <KeyHint keys="U" />}
          </button>
        )}
        {toggle ? (
          <button className="toast-count" aria-expanded={open}
            aria-label={open ? "Show only the newest" : `Show ${undos.length - 1} more you can undo`}
            onClick={e => {
              // Touch browsers may keep focus on the chevron even after it closes.
              tapped.current = e.detail ? e.currentTarget : null;
              if (open) close();
              else { setClosing(false); setExpanded(true); }
            }}>
            {!open && "+" + (undos.length - 1)}<Chevron size={12} />
          </button>
        ) : <button className="icon-btn" aria-label="Dismiss" onClick={e => remove(!e.detail)}><CloseIcon size={12} /></button>}
        {t.action && t.ms > 0 && <span className="toast-life" aria-hidden style={{ "--life": `${t.ms}ms` } as CSSProperties} />}
      </div>
    );
  }
  const errors = list.filter(t => t.tone === "error" && !t.leaving);
  return (
    <>
      {/* Stable keyed additions: opening, folding and changing the count are silent. */}
      <div className="sr-only" aria-live="assertive" aria-atomic={!phone} aria-relevant={phone ? "additions" : undefined}>
        {phone ? errors.map(t => <span key={t.id}>{words(t.text)}</span>) : errors.at(-1)?.text}
      </div>
      {phone && <div className="sr-only" aria-live="polite" aria-relevant="additions">
        {list.map(t => t.tone !== "error" && !t.leaving && <span key={t.id}>{words(t.text)}</span>)}
      </div>}
      <div className="toaster" ref={stack} aria-live={phone ? undefined : "polite"} aria-relevant="additions text">
        <div className="toast-more" hidden />
        {!!undos.length && <div className="toast-undos" data-newest={undos[0].id === newest || undefined}>
          {row(undos[0], 0)}
          {(open || closing) && undos.length > 1 && (
            <div className={"toast-older" + (open ? "" : " closing")} ref={el => { if (el) el.inert = !open; }}>
              {undos.slice(1).map((t, i) => row(t, i + 1))}
            </div>
          )}
        </div>}
        {others.map(t => row(t))}
      </div>
    </>
  );
}
