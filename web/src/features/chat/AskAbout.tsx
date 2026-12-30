import { useContext, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { usePhone, useMedia } from "../../hooks/usePhone";
import { QuoteIcon } from "../../components/icons";
import { useLayer } from "../../lib/layers";
import { MessageBoxContext, type MessageBox } from "../../lib/fileLinkContext";
import { addQuote, pickedIn } from "./askQuote";

/** The selection has to rest this long, so the button doesn't blink between a double and a triple click or while Shift+arrow runs. */
const REST_MS = 150;
/** After a finger lifts from the button its click may come late: until then a cleared selection doesn't take the button away. */
const TAP_MS = 400;
/** Space between the words and the button, and between the button and the chat's edge. */
const GAP = 6;

type Props = {
  log: RefObject<HTMLElement>;
  box: RefObject<HTMLTextAreaElement>;
  setDraft: (next: (prev: string) => string) => void;
  /** The words stand in this file, open beside or over the chat: the quote names it. */
  from?: string;
  /** The words are in the message box, which gets the cursor next: what lies over it goes. */
  onAdded?: () => void;
};

const LABEL = "Add to Chat";

/**
 * Words selected in an AI's answer, or in a file open by the chat, get a small "Add to Chat" button, which quotes them in the message box with the cursor under
 * the quote. Nothing is sent, and the selection is only read, so Copy still works. On a computer it stands by the words;
 * phones and touch screens show their own menu there, so it stands just above the message box. Put it in the
 * `.chat-jump` right after the log.
 */
export function AskAbout(props: Props) {
  const phone = usePhone();
  const touch = useMedia("(pointer: coarse)");
  return phone || touch ? <AskTouch {...props} /> : <AskButton {...props} />;
}

/** The words selected in the log now, when the message box can take them. */
const pickedNow = ({ log, box, from }: Pick<Props, "log" | "box" | "from">) =>
  log.current && box.current && !box.current.disabled ? pickedIn(log.current, document.getSelection(), from !== undefined) : null;

function cursorToEnd(el: HTMLTextAreaElement | null) {
  if (!el) return;
  el.focus();
  el.setSelectionRange(el.value.length, el.value.length);
  el.scrollTop = el.scrollHeight; // a long quote scrolls inside the box: show the line to type on
}

/**
 * Phones and touch screens. Only the selection decides: dragging its handles sends no taps, and scrolling keeps it.
 * A touch can clear the selection before the click comes, so the words are kept from the moment the button is pressed.
 */
function AskTouch({ log, box, setDraft, from, onAdded }: Props) {
  const [words, setWords] = useState<string | null>(null);
  const button = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let held = false;
    const look = (after: number) => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        held = false;
        setWords(pickedNow({ log, box, from })?.text ?? null);
      }, after);
    };
    const onChange = () => { if (!held) look(REST_MS); };
    const onDown = (e: PointerEvent) => {
      if (!button.current?.contains(e.target as Node)) return;
      held = true;
      clearTimeout(timer);
    };
    const onUp = () => { if (held) look(TAP_MS); };
    document.addEventListener("selectionchange", onChange);
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("pointerup", onUp, true);
    document.addEventListener("pointercancel", onUp, true);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("selectionchange", onChange);
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("pointerup", onUp, true);
      document.removeEventListener("pointercancel", onUp, true);
    };
  }, [log, box, from]);

  const ask = () => {
    if (words === null) return;
    setDraft((d) => addQuote(d, words, from));
    setWords(null);
    onAdded?.();
    document.getSelection()?.removeAllRanges(); // the phone's own menu goes with it
    box.current?.focus(); // inside the tap, or an iPhone keeps its keyboard shut
    requestAnimationFrame(() => cursorToEnd(box.current));
  };

  return words === null ? null : (
    <button ref={button} type="button" className="btn ask-btn above-box"
      onMouseDown={(e) => e.preventDefault()} onClick={ask}><QuoteIcon size={16} aria-hidden />{LABEL}</button>
  );
}

function AskButton({ log, box, setDraft, from, onAdded }: Props) {
  const [picked, setPicked] = useState<ReturnType<typeof pickedIn>>(null);
  const anchor = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  /** What had the keyboard before Tab went to the button; Escape gives it back. */
  const cameFrom = useRef<HTMLElement | null>(null);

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
        setPicked(pickedNow({ log, box, from }));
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
  }, [log, box, from]);

  // Escape takes only the button away; the next one closes what is around the chat.
  useLayer(() => {
    if (document.activeElement === button.current) cameFrom.current?.focus({ preventScroll: true });
    setPicked(null);
  }, { active: !!picked, escapeOnly: true });

  // Tab goes to the button first, wherever the browser would have gone from the selection.
  useEffect(() => {
    if (!picked) return;
    cameFrom.current = null;
    const onKey = (e: KeyboardEvent) => {
      const at = document.activeElement as HTMLElement | null;
      if (e.key !== "Tab" || e.shiftKey || e.metaKey || e.ctrlKey || e.altKey || at === button.current) return;
      if (at?.matches("input, textarea, select, [contenteditable='true']")) return;
      e.preventDefault();
      e.stopPropagation();
      cameFrom.current = at === document.body ? null : at;
      button.current?.focus({ preventScroll: true });
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [picked]);

  // By the end the person selected towards, on the side away from the words, and always inside the chat.
  useLayoutEffect(() => {
    const el = button.current, base = anchor.current?.getBoundingClientRect(), all = log.current?.getBoundingClientRect();
    if (!picked || !el || !base || !all) return;
    // The anchor stands where the message box begins, also where that floats over the log (the Chat page).
    const view = { top: all.top, left: all.left, right: all.right, bottom: Math.min(all.bottom, base.top) };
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
    setDraft((d) => addQuote(d, picked.text, from));
    setPicked(null);
    onAdded?.();
    requestAnimationFrame(() => cursorToEnd(box.current));
  };

  return (
    <div className="ask-anchor" ref={anchor}>
      {picked && (
        // Pressing it must not clear the selection.
        <button ref={button} type="button" className="btn ask-btn"
          title="Quote these words in the message box" onMouseDown={(e) => e.preventDefault()} onClick={ask}><QuoteIcon size={14} aria-hidden />{LABEL}</button>
      )}
    </div>
  );
}

/** Tells the files opened from this chat where its message box is (FileLinksProvider), while the chat shows. */
export function useMessageBox({ box, setDraft }: MessageBox) {
  const give = useContext(MessageBoxContext);
  const set = useRef(setDraft);
  set.current = setDraft;
  useEffect(() => {
    if (!give) return;
    const mine: MessageBox = { box, setDraft: (next) => set.current(next) };
    give(() => mine);
    return () => give((now) => (now === mine ? null : now));
  }, [give, box]);
}
