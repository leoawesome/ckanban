// Inbox row swipes on a phone, as plain numbers (no DOM, no React: swipe.test.ts loads this file).

/** How far (px) a row must be swiped to act on release; a shorter swipe springs back. */
export const SWIPE_COMMIT = 110;
/** Finger travel (px) before the swipe decides whether it is sideways (a swipe) or up and down (a scroll). */
export const SWIPE_SLOP = 10;
/** How far (px) a row that can't do the action gives before it stops (it then springs back). */
export const SWIPE_GIVE = 24;

export type SwipeAction = "done" | "snooze";
/** Right is Mark done, left is Snooze. */
export const swipeActionOf = (dx: number): SwipeAction | null => (dx > 0 ? "done" : dx < 0 ? "snooze" : null);

/**
 * After the finger has moved (dx, dy) from where it went down: "swipe" once it moves more sideways than up or down
 * past SWIPE_SLOP, "scroll" once it moves more up or down, null while it is still too small to tell.
 */
export function swipeAxis(dx: number, dy: number): "swipe" | "scroll" | null {
  if (Math.max(Math.abs(dx), Math.abs(dy)) < SWIPE_SLOP) return null;
  return Math.abs(dx) > Math.abs(dy) ? "swipe" : "scroll";
}

/**
 * Where the row is drawn for a finger at dx: with the finger while that direction's action is allowed, else a few
 * pixels of give (a quarter of the travel, at most SWIPE_GIVE) so the row says "not this way".
 */
export function swipeOffset(dx: number, allowed: { done: boolean; snooze: boolean }): number {
  const a = swipeActionOf(dx);
  if (!a || allowed[a]) return dx;
  return Math.sign(dx) * Math.min(Math.abs(dx) / 4, SWIPE_GIVE);
}

/** What letting go at dx does: the action once the row is SWIPE_COMMIT or more away and that action is allowed. */
export function swipeRelease(dx: number, allowed: { done: boolean; snooze: boolean }): SwipeAction | null {
  const a = swipeActionOf(dx);
  return a && allowed[a] && Math.abs(dx) >= SWIPE_COMMIT ? a : null;
}
