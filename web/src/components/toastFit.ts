/**
 * How many of the oldest messages to hide so the stack fits in `room` px (heights oldest first, `gap` between them).
 * The newest always shows. The list is at most 3 long (toast.tsx), so the loop is tiny.
 */
export function hiddenOldest(heights: number[], room: number, gap: number): number {
  let used = 0;
  for (let i = heights.length - 1; i >= 0; i--) {
    used += heights[i] + (i < heights.length - 1 ? gap : 0);
    if (used > room && i < heights.length - 1) return i + 1;
  }
  return 0;
}

/**
 * How the stack fits in `room` px (pass 10: three long Undo messages at 844x390 hid the oldest without a sign).
 * First every message as it is; then each cut to one line (`compact`); only if that still can't fit, the oldest hide
 * behind a "+N more" line of height `more` (so its own room is kept too). `measure(compact)` gives the heights,
 * oldest first, in that mode. toast.tsx pauses hidden messages, so no Undo runs out unseen.
 */
export function planStack(measure: (compact: boolean) => number[], room: number, gap: number, more: number): { compact: boolean; hide: number } {
  if (!hiddenOldest(measure(false), room, gap)) return { compact: false, hide: 0 };
  const heights = measure(true);
  if (!hiddenOldest(heights, room, gap)) return { compact: true, hide: 0 };
  return { compact: true, hide: hiddenOldest(heights, room - more - gap, gap) };
}
