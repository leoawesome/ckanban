/** Quick reply buttons under Claude's latest message (the `replies` the board read from its hidden block). */

/** How long a tapped reply waits before it goes, so Undo can take it back. */
export const QUICK_HOLD_MS = 5000;
/** How long a press lasts before it puts the reply in the message box instead of sending it. */
export const QUICK_PRESS_MS = 500;

/**
 * The buttons to draw under the newest reply, or none. They show only on the latest Claude message, once its turn has
 * ended and while nothing newer has come: later blocks must all be Claude's own (steps after the text), and nothing
 * may be on its way (a sent message, a live or handed-over reply, a message held for Claude).
 */
export function quickReplies(o: {
  replies?: string[];
  /** Speakers of the blocks after the newest reply (ChatParts' speaker()). */
  later: string[];
  /** Claude is working or stopping, a reply streams or waits for its saved copy, or a message of the user's is on its way. */
  busy: boolean;
  /** Copied history of a branched ticket. */
  old: boolean;
}): string[] {
  if (!o.replies?.length || o.busy || o.old) return [];
  if (o.later.some((s) => s !== "claude")) return [];
  return o.replies.slice(0, 3);
}

/** Whole seconds left of a hold, for "Undo · 4s". */
export function secondsLeft(until: number, now: number): number {
  return Math.max(0, Math.ceil((until - now) / 1000));
}
