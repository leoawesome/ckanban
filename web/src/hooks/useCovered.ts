// The message box floats over the messages: how much of them it covers.
import { useLayoutEffect, useRef, useState, type RefObject } from "react";

/**
 * `over` is the box with everything that stands over it, at the bottom of the chat (`.chat-over`). The messages run on behind
 * it, so its height is what they have to keep free at their end: that goes into `under` and, as `--under`, to the log's
 * padding (styles.css, "The message box floats"). `resized` follows at once, so the newest message is never behind the box
 * for a moment. Nothing here runs while the chat scrolls.
 * Returns the same number for what has to be drawn or measured again.
 */
export function useCovered(over: RefObject<HTMLElement | null>, under: { current: number }, resized: () => void): number {
  const [covers, setCovers] = useState(0);
  const tell = useRef(resized);
  tell.current = resized;
  useLayoutEffect(() => {
    const el = over.current, chat = el?.parentElement;
    if (!el || !chat) return;
    const fit = () => {
      const now = el.offsetHeight;
      if (now === under.current) return;
      under.current = now;
      chat.style.setProperty("--under", `${now}px`);
      tell.current();
      setCovers(now);
    };
    fit();
    if (typeof ResizeObserver === "undefined") return;
    const size = new ResizeObserver(fit);
    size.observe(el);
    return () => size.disconnect();
  }, [over, under]);
  return covers;
}
