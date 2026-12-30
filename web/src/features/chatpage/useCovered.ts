// The message box floats over the messages: how much of them it covers.
import { useLayoutEffect, useRef, useState, type RefObject } from "react";

/**
 * `clear` fills what the message box and everything over it leave free, so the rest of the chat is covered: that goes into
 * `under` and, as `--chatp-under`, to the log's padding (styles.css, "The message box floats"). `resized` follows at once, so
 * the newest message is never behind the box for a moment. Nothing here runs while the chat scrolls.
 * Returns the same number for what has to be drawn or measured again.
 */
export function useCovered(clear: RefObject<HTMLElement | null>, under: { current: number }, resized: () => void): number {
  const [covers, setCovers] = useState(0);
  const tell = useRef(resized);
  tell.current = resized;
  useLayoutEffect(() => {
    const el = clear.current, chat = el?.parentElement;
    if (!el || !chat) return;
    const fit = () => {
      const now = Math.max(0, chat.clientHeight - el.offsetHeight);
      if (now === under.current) return;
      under.current = now;
      chat.style.setProperty("--chatp-under", `${now}px`);
      tell.current();
      setCovers(now);
    };
    fit();
    const size = new ResizeObserver(fit);
    size.observe(el);
    return () => size.disconnect();
  }, [clear, under]);
  return covers;
}
