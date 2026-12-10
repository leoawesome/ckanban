// Plain shapes, not the API types: the root type check runs this file's tests without the browser's types.
type ShapeAt = { at: string };

/** What "Shape is right, finish it" sends as the user's message (the run's prompt says what to do then). */
export const SHAPE_OK = "Shape is right, finish it.";

/** Files shown before "Show all N". */
export const SHAPE_FILES_SHOWN = 5;

/** The message for "What should change?". */
export function shapeChangeMessage(text: string): string {
  return `Change the shape: ${text.trim()}`;
}

/**
 * The ticket menu offers the shape check: a standalone ticket, or a main ticket with no tasks yet (it applies once that
 * ticket's work runs as one session; a main ticket that splits into tasks never uses it). Never a task.
 */
export function shapeAllowed(t: { main?: boolean | null; tool?: boolean | null; familyCard?: { tasks?: number } | null }): boolean {
  if (t.tool) return false;
  return !t.main || !t.familyCard?.tasks;
}

/**
 * A shape check still waits for the user: it is the ticket's current one (`shape`), no run is going, and the user hasn't
 * written since it came (`lastMineAt`: their last message's time).
 */
export function shapeWaiting(t: { shape?: ShapeAt | null }, item: ShapeAt, running: boolean, lastMineAt?: string): boolean {
  if (running || !t.shape || t.shape.at !== item.at) return false;
  return !lastMineAt || Date.parse(lastMineAt) < Date.parse(item.at);
}

/** The card's "Shape check" chip: the ticket's shape check waits and it isn't working. */
export function shapeChip(t: { shape?: ShapeAt | null; status: string }, working: boolean): boolean {
  return !!t.shape && !working && t.status !== "done" && t.status !== "backlog";
}

/** "12 lines", "1 line", "" when unknown (a binary file, a folder without version history). */
export function linesText(n: number | null): string {
  return n == null ? "" : `${n.toLocaleString("en-US")} line${n === 1 ? "" : "s"}`;
}
