// No import from ./api: the server-side typecheck reads this file too (no DOM there).
type Flagged = { lessUsed?: boolean };
type Named = Flagged & { slug: string };

/** Main boards first, then the ones moved to "Less used" (`lessUsed: true`), each group keeping the server's order (the
 * user's own, then by creation date). Every board list and the `[` `]` keys use this order. Boards are a handful, so a
 * plain sort is fine. */
export function orderBoards<T extends Flagged>(boards: T[]): T[] {
  return [...boards.filter((b) => !b.lessUsed), ...boards.filter((b) => b.lessUsed)];
}

/** The boards the 1…9 keys reach, in order: main boards only, so the Less used ones never take a number. */
export function digitBoards<T extends Flagged>(boards: T[]): T[] {
  return orderBoards(boards).filter((b) => !b.lessUsed).slice(0, 9);
}

/** The "Less used" line in a `Line`: the boards after it are in that group. No slug is empty. */
export const LESS_USED = "";
/** The boards' slugs from top to bottom with the "Less used" line between the two groups. */
export type Line = string[];

/** One board moved: the whole new order, and its group when that changed. Saved in one call. */
export interface BoardMove { slug: string; order: string[]; lessUsed?: boolean }

export function lineOf(boards: Named[]): Line {
  return [...boards.filter((b) => !b.lessUsed).map((b) => b.slug), LESS_USED, ...boards.filter((b) => b.lessUsed).map((b) => b.slug)];
}

const isLow = (line: Line, slug: string) => line.indexOf(slug) > line.indexOf(LESS_USED);

/** Where a board stands: its place in its group, from 1, and how many are there. */
export function placeIn(line: Line, slug: string): { at: number; of: number; low: boolean } {
  const cut = line.indexOf(LESS_USED);
  const low = isLow(line, slug);
  const group = low ? line.slice(cut + 1) : line.slice(0, cut);
  return { at: group.indexOf(slug) + 1, of: group.length, low };
}

/** `slug` taken out of the line and put back before place `at` of what is left. */
export function putAt(line: Line, slug: string, at: number): Line {
  const rest = line.filter((s) => s !== slug);
  return [...rest.slice(0, at), slug, ...rest.slice(at)];
}

/** One up (-1) or down (1) within its group; null at the group's end. */
export function stepped(line: Line, slug: string, by: -1 | 1): Line | null {
  const i = line.indexOf(slug);
  const other = line[i + by];
  return i < 0 || other === undefined || other === LESS_USED ? null : putAt(line, slug, i + by);
}

/** Into the other group: to the top of Less used, or to the end of the main boards. */
export function regrouped(line: Line, slug: string): Line {
  const cut = line.filter((s) => s !== slug).indexOf(LESS_USED);
  return putAt(line, slug, isLow(line, slug) ? cut : cut + 1);
}

/** What to save after `slug` went from `before` to `after`; null when nothing changed. */
export function moveOf(before: Line, after: Line, slug: string): BoardMove | null {
  if (after.every((s, i) => s === before[i])) return null;
  const low = isLow(after, slug);
  return { slug, order: after.filter((s) => s !== LESS_USED), ...(low !== isLow(before, slug) ? { lessUsed: low } : {}) };
}

/** The boards after a move, before the server has answered. One made meanwhile stays last in its group. */
export function applyMove<T extends Named>(boards: T[], move: BoardMove): T[] {
  const at = new Map(move.order.map((s, i) => [s, i]));
  const place = (b: T) => at.get(b.slug) ?? Infinity;
  const next = boards.map((b) => (b.slug === move.slug && move.lessUsed !== undefined ? { ...b, lessUsed: move.lessUsed } : b));
  return orderBoards(next.sort((a, b) => (place(a) === place(b) ? 0 : place(a) - place(b))));
}

/** The rows' heights during a drag, by slug (the line's under `LESS_USED`). */
export type Heights = ReadonlyMap<string, number>;

/** Where each row of the line starts, from the top of the list. */
export function topsOf(line: Line, heights: Heights): Map<string, number> {
  const tops = new Map<string, number>();
  let y = 0;
  for (const s of line) {
    tops.set(s, y);
    y += heights.get(s) ?? 0;
  }
  return tops;
}

/** The line once the middle of the dragged row is at `middle`: it passes a row when it passes that row's middle, and a
 * folded Less used header (`folded`) as soon as it reaches it, so dropping on the header puts the board in the group. */
export function draggedTo(line: Line, slug: string, middle: number, heights: Heights, folded: boolean): Line {
  let now = line;
  // Each step passes one row; the row's own gap moves with it, so it can't swing back and forth.
  for (let n = 0; n < line.length; n++) {
    const tops = topsOf(now, heights);
    const i = now.indexOf(slug);
    const edge = (s: string) => tops.get(s)! + (folded && s === LESS_USED ? 0 : (heights.get(s) ?? 0) / 2);
    if (i > 0 && middle < edge(now[i - 1])) now = putAt(now, slug, i - 1);
    else if (i < now.length - 1 && middle > edge(now[i + 1])) now = putAt(now, slug, i + 1);
    else break;
  }
  return now;
}
