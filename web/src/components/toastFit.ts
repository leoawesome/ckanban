/**
 * How many of the oldest messages to hide so the stack fits in `room` px (heights oldest first, `gap` between them).
 * The newest always shows. Hidden messages keep their timers and Undo, and come back as newer ones go.
 * The list is at most 3 long (toast.tsx), so the loop is tiny.
 */
export function hiddenOldest(heights: number[], room: number, gap: number): number {
  let used = 0;
  for (let i = heights.length - 1; i >= 0; i--) {
    used += heights[i] + (i < heights.length - 1 ? gap : 0);
    if (used > room && i < heights.length - 1) return i + 1;
  }
  return 0;
}
