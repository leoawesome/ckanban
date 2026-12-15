// What a look's "move" request (kit 3) does on the board: exactly what a drag on the board would, worked out the way
// Board.tsx works out a drop (columns.ts dropOrder), or nothing. Pure, so it is tested on its own (lookMove.test.ts).
//
// The board only takes moves from built-in looks (LookView.tsx checks that, and the tap). Here the request itself is
// checked against what the page holds now: only cards the board shows count (as for a drag), the ticket's card must sit in Backlog (the Office's idea shelf), the target
// must be Backlog, Planning or Queued (`ready`), and a `before` ticket must sit in Backlog too. Anything else is null.
import { boardColumnOf, dropOrder, groupByColumn, type Status } from "../board/columns";
import { onBoard } from "../family/family";
import type { KitMoveTarget } from "./kit";

/** The ticket fields a move reads (a board Ticket has them all). */
type Placed = NonNullable<Parameters<typeof onBoard>[0]> & { id: string; status: Status; order: number; pinnedAt?: string | null; slotWait?: { at: string } | null; running?: boolean; main?: boolean; familyWorking?: number; stepsRunning?: number };

export interface LookMove { id: string; status: Status; order: number }

/**
 * The board move for a look's request, or null when the board shouldn't act. `tickets`: the board's loaded tickets.
 * Into Planning or Queued the ticket joins the end of that column, as a drop on the column does; in Backlog it lands
 * above `before` (the end when null). Moving to where it already is gives null.
 */
export function planLookMove<T extends Placed>(req: { id: string; to: KitMoveTarget; before: string | null }, all: T[]): LookMove | null {
  // The board's columns hold only the cards it shows (a hidden task can't be dragged, nor dropped next to).
  const tickets = all.filter((t) => onBoard(t));
  const ticket = tickets.find((t) => t.id === req.id);
  if (!ticket || boardColumnOf(ticket) !== "backlog") return null;
  if (req.to !== "backlog" && req.to !== "planning" && req.to !== "ready") return null;
  const byColumn = groupByColumn(tickets);
  const original = byColumn.get(req.to) ?? [];
  const list = original.filter((t) => t.id !== ticket.id);
  let index = list.length;
  if (req.to === "backlog" && req.before !== null) {
    const at = list.findIndex((t) => t.id === req.before);
    if (at < 0) return null;
    index = at;
  }
  const order = dropOrder(ticket, req.to, list, index);
  if (order === null) return null;
  if (req.to === ticket.status && order === ticket.order) return null;
  return { id: ticket.id, status: req.to, order };
}
