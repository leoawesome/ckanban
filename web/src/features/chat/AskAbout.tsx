import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { usePhone, useMedia } from "../../hooks/usePhone";
import { useLayer } from "../../lib/layers";
import { addQuote, pickedIn } from "./askQuote";

/** The selection has to rest this long, so the button doesn't blink between a double and a triple click or while Shift+arrow runs. */
const REST_MS = 150;
/** Space between the words and the button, and between the button and the chat's edge. */
const GAP = 6;

type Props = {
  log: RefObject<HTMLElement>;
  box: RefObject<HTMLTextAreaElement>;
  setDraft: (next: (prev: string) => string) => void;
};

/**
 * Computers only: words selected in an AI's answer get a small "Ask" button, which quotes them in the message box with
 * the cursor under the quote. Nothing is sent, and the selection is only read, so Copy still works. Phones and touch
 * screens show their own menu on a selection. Put it in the `.chat-jump` right after the log.
 */
export function AskAbout(props: Props) {
  const phone = usePhone();
  const touch = useMedia("(pointer: coarse)");
  return phone || touch ? null : <AskButton {...props} />;
}

function AskButton({ log, box, setDraft }: Props) {
  const [picked, setPicked] = useState<ReturnType<typeof pickedIn>>(null);
  const anchor = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  /** What had the keyboard before Tab went to the button; Escape gives it back. */
  const from = useRef<HTMLElement | null>(null);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pressing = false;
    let changed = false;
    const hide = () => {
      clearTimeout(timer);
      setPicked(null);
    };
    const look = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        changed = false;
        setPicked(log.current && box.current && !box.current.disabled ? pickedIn(log.current, document.getSelection()) : null);
      }, REST_MS);
    };
    const onChange = () => {
      changed = true;
      if (!pressing) look();
    };
    const onDown = (e: PointerEvent) => {
      // A right click (also Ctrl+click on a Mac) opens the browser's own menu for the selection; its release may never come.
      if (e.button !== 0 || e.ctrlKey || button.current?.contains(e.target as Node)) return;
      pressing = true;
      hide();
    };
    const onUp = () => {
      pressing = false;
      // A click that left the selection alone (on a button elsewhere) doesn't bring it back.
      if (changed) look();
    };
    const onScroll = (e: Event) => {
      if (log.current && (e.target as Node).contains(log.current)) hide();
    };
    document.addEventListener("selectionchange", onChange);
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("pointerup", onUp, true);
    document.addEventListener("pointercancel", onUp, true);
    document.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", hide);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("selectionchange", onChange);
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("pointerup", onUp, true);
      document.removeEventListener("pointercancel", onUp, true);
      document.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", hide);
    };
  }, [log, box]);

  // Escape takes only the button away; the next one closes what is around the chat.
  useLayer(() => {
    if (document.activeElement === button.current) from.current?.focus({ preventScroll: true });
    setPicked(null);
  }, { active: !!picked, escapeOnly: true });

  // Tab goes to the button first, wherever the browser would have gone from the selection.
  useEffect(() => {
    if (!picked) return;
    from.current = null;
    const onKey = (e: KeyboardEvent) => {
      const at = document.activeElement as HTMLElement | null;
      if (e.key !== "Tab" || e.shiftKey || e.metaKey || e.ctrlKey || e.altKey || at === button.current) return;
      if (at?.matches("input, textarea, select, [contenteditable='true']")) return;
      e.preventDefault();
      e.stopPropagation();
      from.current = at === document.body ? null : at;
      button.current?.focus({ preventScroll: true });
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [picked]);

  // By the end the person selected towards, on the side away from the words, and always inside the chat.
  useLayoutEffect(() => {
    const el = button.current, base = anchor.current?.getBoundingClientRect(), view = log.current?.getBoundingClientRect();
    if (!picked || !el || !base || !view) return;
    const rects = [...picked.range.getClientRects()].filter((r) => r.width > 0);
    const above = rects[0], below = rects[rects.length - 1];
    if (!above || !below) return;
    const w = el.offsetWidth, h = el.offsetHeight;
    const up = above.top - GAP - h, down = below.bottom + GAP;
    const fits = (y: number) => y >= view.top + GAP && y + h <= view.bottom - GAP;
    const useUp = picked.backward ? fits(up) || !fits(down) : !fits(down) && fits(up);
    const x = useUp ? above.left : below.right - w;
    const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(max, n));
    el.style.left = `${clamp(x, view.left + GAP, view.right - GAP - w) - base.left}px`;
    el.style.top = `${clamp(useUp ? up : down, view.top + GAP, view.bottom - GAP - h) - base.top}px`;
  }, [picked, log]);

  const ask = () => {
    if (!picked) return;
    setDraft((d) => addQuote(d, picked.text));
    setPicked(null);
    requestAnimationFrame(() => {
      const el = box.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
      el.scrollTop = el.scrollHeight; // a long quote scrolls inside the box: show the line to type on
    });
  };

  return (
    <div className="ask-anchor" ref={anchor}>
      {picked && (
        // Pressing it must not clear the selection.
        <button ref={button} type="button" className="btn ask-btn" aria-label="Ask about the selected words"
          title="Quote these words in the message box" onMouseDown={(e) => e.preventDefault()} onClick={ask}>Ask</button>
      )}
    </div>
  );
}
