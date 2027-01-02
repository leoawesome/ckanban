import { useEffect, useRef, type RefObject } from "react";
import { scrollForDesk } from "./useShrinkHeader";
import { endTop, gapOf as bottomGap, NEAR_BOTTOM, onContentChange, stickAfterScroll, USER_CHANGE_MS } from "../features/chat/chatFollow";

/**
 * Keeps a chat log pinned to the bottom while it was at the bottom, like a chat app. Shared by the ticket chat and the
 * Ask (quick) chat. Anything that changes the log's content or size is caught: Claude's reply, cards, the Working line,
 * a picture finishing loading, and the log getting shorter because the message box grew (typing several lines).
 * Scrolled up to read, nothing moves: `onNew` is called instead (the "New messages" button).
 * While the user presses in the log (selecting text, dragging, touching), new content waits until they let go.
 * endForm: the open form at the end of the chat, or the message card he types in, if any; the chat then follows no
 * further than its top (endTop).
 * under: how much of the log's bottom lies behind the message box that floats over it (useCovered.ts), kept free by the
 * log's own padding. It counts as if the log ended above the box; whoever changes it calls `resized` in the same step.
 */
export function useChatFollow(scroller: RefObject<HTMLDivElement | null>, onNew: () => void, endForm?: () => HTMLElement | undefined, under?: { readonly current: number }) {
  const endFormRef = useRef(endForm);
  endFormRef.current = endForm;
  const endOf = (el: HTMLElement) => {
    const form = endFormRef.current?.();
    return endTop(el, form ? form.getBoundingClientRect().top - el.getBoundingClientRect().top : null);
  };
  const gapOf = (el: HTMLElement) => Math.max(0, endOf(el) - el.scrollTop);
  // Following can stop at a form. Only the physical end leaves empty padding behind the box.
  const markBottom = (el: HTMLElement) => {
    if (under) el.toggleAttribute("data-at-bottom", bottomGap(el) <= 1);
  };
  const stickToBottom = useRef(true);
  // Bottom gap and scroll position as last seen, to tell new content below the view from a scroll.
  const lastGap = useRef(0);
  const lastTop = useRef(0);
  const viewport = useRef({ width: 0, height: 0 });
  const recheck = useRef(() => {});
  /** The part of the log the user sees. */
  const heightOf = (el: HTMLElement) => el.clientHeight - (under?.current ?? 0);
  function rememberSize(el: HTMLElement) {
    viewport.current.width = el.clientWidth;
    viewport.current.height = heightOf(el);
  }
  /** How much shorter the log got since it was last seen (a phone's keyboard, a growing message box); 0 at another width. */
  const shrunkBy = (el: HTMLElement) => viewport.current.width === el.clientWidth ? Math.max(0, viewport.current.height - heightOf(el)) : 0;
  const pressing = useRef(false);
  const held = useRef(false);
  const releasedAt = useRef(0);
  const onNewRef = useRef(onNew);
  onNewRef.current = onNew;

  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    // Only the open ticket has a desk immediately above its panel body. Wrapping its labels, or a phone's bar coming or
    // going (looked up each time), moves the top of the log, while the composer stays put.
    const deskNow = () => {
      const above = el.closest(".panel-body")?.previousElementSibling;
      return above instanceof HTMLElement && above.matches(".dk-strip") ? above.offsetHeight : 0;
    };
    markBottom(el);
    let deskHeight = deskNow();
    rememberSize(el);
    const check = () => {
      const height = deskNow();
      const shift = height - deskHeight;
      deskHeight = height;
      if (shift && !stickToBottom.current) {
        // Keep the same line on screen. During a gesture leave scrolling to the
        // reader, but still discount the resize when detecting a new reply.
        if (pressing.current || el.scrollTop === 0) lastGap.current += shift;
        else scrollForDesk(el, el.scrollTop + shift);
      }
      const after = gapOf(el);
      // The jump row and growing composer shorten the viewport without adding
      // messages. Width changes also rewrap history. Keep following at the tail.
      if (!stickToBottom.current) {
        const { width, height } = viewport.current;
        if (width !== el.clientWidth) lastGap.current = after;
        else if (!shift) lastGap.current += height - heightOf(el);
      }
      // His tap in the log that opened the message box's keyboard only made the log shorter; in a field of the log he
      // stays where he types.
      const typesHere = el !== document.activeElement && el.contains(document.activeElement);
      const keyboard = stickToBottom.current && !typesHere && shrunkBy(el) > 0 && after - lastGap.current <= shrunkBy(el) + 1;
      rememberSize(el);
      const userCaused = !keyboard && Date.now() - releasedAt.current < USER_CHANGE_MS;
      const what = onContentChange({ before: lastGap.current, after, stuck: stickToBottom.current, pressing: pressing.current, userCaused });
      if (userCaused && after > lastGap.current) stickToBottom.current = after < NEAR_BOTTOM;
      if (what === "scroll" && shift) scrollForDesk(el, endOf(el));
      else if (what === "scroll") el.scrollTop = endOf(el);
      else if (what === "hold") held.current = true;
      else if (what === "button") onNewRef.current();
      lastGap.current = gapOf(el);
      lastTop.current = el.scrollTop;
      markBottom(el);
    };
    recheck.current = check;
    const mo = new MutationObserver(check);
    mo.observe(el, { childList: true, subtree: true, characterData: true });
    const ro = new ResizeObserver(check);
    // The padding for a floating box changes only the content box, and `resized` tells that.
    ro.observe(el, { box: under ? "border-box" : "content-box" });
    el.addEventListener("load", check, true);
    const press = () => { pressing.current = true; };
    const release = () => {
      if (!pressing.current) return;
      pressing.current = false;
      releasedAt.current = Date.now();
      if (held.current && stickToBottom.current) el.scrollTop = endOf(el);
      held.current = false;
      lastGap.current = gapOf(el);
    };
    el.addEventListener("mousedown", press);
    el.addEventListener("touchstart", press, { passive: true });
    window.addEventListener("mouseup", release);
    window.addEventListener("touchend", release);
    window.addEventListener("touchcancel", release);
    return () => {
      mo.disconnect();
      ro.disconnect();
      el.removeEventListener("load", check, true);
      el.removeEventListener("mousedown", press);
      el.removeEventListener("touchstart", press);
      window.removeEventListener("mouseup", release);
      window.removeEventListener("touchend", release);
      window.removeEventListener("touchcancel", release);
    };
  }, []);

  /** Call from the log's onScroll: updates whether it follows. Returns the bottom gap and whether it moved up. */
  const noteScroll = (el: HTMLElement) => {
    markBottom(el);
    const gap = gapOf(el);
    const movedUp = el.scrollTop < lastTop.current - 2;
    // The browser tells an earlier scroll late, after the keyboard made the log shorter: the gap is the keyboard's, he
    // didn't scroll up. The ResizeObserver, which runs next, follows to the new end.
    if (stickToBottom.current && !movedUp && shrunkBy(el) > 0) return { gap, movedUp };
    // A scroll can record the resized viewport before ResizeObserver runs.
    rememberSize(el);
    stickToBottom.current = stickAfterScroll({ gap, stuck: stickToBottom.current, movedDown: el.scrollTop > lastTop.current });
    lastTop.current = el.scrollTop;
    lastGap.current = gap;
    return { gap, movedUp };
  };

  return { stickToBottom, lastGap, pressing, noteScroll, endOf, gapOf, resized: () => recheck.current() };
}
