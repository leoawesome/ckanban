import { useEffect, useRef, type ReactNode } from "react";
import { useNow } from "../../hooks/useNow";
import { fullTime, timeAgo } from "../../lib/time";

/**
 * An answered key box's or Connect box's closed line: what happened, then a small "Connected just now" (verb and the
 * answer's time). The board's "carry on" message to Claude is hidden from the chat, so this line is the only sign.
 */
export function BoxDone({ ok, children, verb, at, action, focus = false, className = "" }: {
  /** The green ✓ line (connected, saved); otherwise muted (skipped, closed). */
  ok: boolean;
  children: ReactNode;
  verb: string;
  /** When it was answered; no time line without it (an answer saved before the board kept one). */
  at?: string;
  /** Under the line: what can still be done about it. */
  action?: ReactNode;
  /** Takes the keyboard when it comes in place of the field that had it. */
  focus?: boolean;
  className?: string;
}) {
  useNow(!!at);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => { if (focus) box.current?.focus({ preventScroll: true }); }, [focus]);
  return (
    <div ref={box} tabIndex={focus ? -1 : undefined} className={`keys-box done ${className}`.trim()}>
      <span className={ok ? "keys-saved" : "muted small"}>{children}</span>
      {at && <time className="muted small" dateTime={at} title={fullTime(at)}>{verb} {timeAgo(at)}</time>}
      {action && <div className="keys-actions">{action}</div>}
    </div>
  );
}
