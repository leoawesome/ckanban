import type { ReactNode } from "react";
import { useNow } from "../../hooks/useNow";
import { fullTime, timeAgo } from "../../lib/time";

/**
 * An answered key box's or Connect box's closed line: what happened, then a small "Connected just now" (verb and the
 * answer's time). The board's "carry on" message to Claude is hidden from the chat, so this line is the only sign.
 */
export function BoxDone({ ok, children, verb, at, className = "" }: {
  /** The green ✓ line (connected, saved); otherwise muted (skipped, closed). */
  ok: boolean;
  children: ReactNode;
  verb: string;
  /** When it was answered; no time line without it (an answer saved before the board kept one). */
  at?: string;
  className?: string;
}) {
  useNow(!!at);
  return (
    <div className={`keys-box done ${className}`.trim()}>
      <span className={ok ? "keys-saved" : "muted small"}>{children}</span>
      {at && <time className="muted small" dateTime={at} title={fullTime(at)}>{verb} {timeAgo(at)}</time>}
    </div>
  );
}
