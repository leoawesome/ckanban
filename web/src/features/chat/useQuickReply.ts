import { useEffect, useRef, useState } from "react";
import { QUICK_HOLD_MS } from "./quickReplyRules";

/** A tapped reply held for a few seconds before it goes (key: the message it answers). */
export type HeldReply = { key: string; text: string; until: number };

/**
 * Quick reply sending: a tap holds the reply for QUICK_HOLD_MS, then sends it; Undo drops it before Claude gets it.
 * flush() sends a held reply at once (the user sent something else meanwhile, so it keeps its place before that); closing
 * the chat sends it too, as tapped.
 */
export function useQuickReply(send: (text: string) => void) {
  const [held, setHeld] = useState<HeldReply | null>(null);
  const heldRef = useRef<HeldReply | null>(null);
  const sendRef = useRef(send);
  sendRef.current = send;
  const timer = useRef<ReturnType<typeof setTimeout>>();
  const set = (h: HeldReply | null) => {
    heldRef.current = h;
    setHeld(h);
  };
  const flush = () => {
    clearTimeout(timer.current);
    const h = heldRef.current;
    if (!h) return;
    set(null);
    sendRef.current(h.text);
  };
  const hold = (key: string, text: string) => {
    // One at a time: a second tap while one waits does nothing.
    if (heldRef.current) return;
    set({ key, text, until: Date.now() + QUICK_HOLD_MS });
    timer.current = setTimeout(flush, QUICK_HOLD_MS);
  };
  const undo = () => {
    clearTimeout(timer.current);
    set(null);
  };
  useEffect(() => () => flush(), []);
  return { held, hold, undo, flush };
}
