// No import from ./api: the server-side typecheck reads this file too (no DOM there).
type Flagged = { lessUsed?: boolean };

/** Main boards first, then the ones moved to "Less used" (`lessUsed: true`), each group keeping the server's order
 * (creation date). Every board list and the `[` `]` keys use this order. Boards are a handful, so a plain sort is fine. */
export function orderBoards<T extends Flagged>(boards: T[]): T[] {
  return [...boards.filter((b) => !b.lessUsed), ...boards.filter((b) => b.lessUsed)];
}

/** The boards the 1…9 keys reach, in order: main boards only, so the Less used ones never take a number. */
export function digitBoards<T extends Flagged>(boards: T[]): T[] {
  return orderBoards(boards).filter((b) => !b.lessUsed).slice(0, 9);
}
