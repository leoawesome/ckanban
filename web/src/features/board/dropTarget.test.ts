import { expect, test } from "bun:test";
import type { ClientRect, CollisionDetection } from "@dnd-kit/core";
import { collision } from "./dropTarget";

const rect = (left: number, top: number, width: number, height: number): ClientRect => ({ left, top, width, height, right: left + width, bottom: top + height });
type Spot = [id: string, column: string, rect: ClientRect];
/** What a drag lands on with these drop spots, at this pointer (null: a keyboard drag with the card at `card`). */
function over(spots: Spot[], pointerCoordinates: { x: number; y: number } | null, card = rect((pointerCoordinates?.x ?? 0) - 150, (pointerCoordinates?.y ?? 0) - 40, 300, 80)) {
  const args = {
    active: { id: "dragged" }, collisionRect: card, pointerCoordinates,
    droppableRects: new Map(spots.map(([id, , r]) => [id, r])),
    droppableContainers: spots.map(([id, column]) => ({ id, disabled: false, data: { current: { column } } })),
  } as unknown as Parameters<CollisionDetection>[0];
  return collision(args)[0]?.id;
}

// Need me shows 600px of a list of 20 cards (90px each), scrolled to its top; Done sits right under it.
const NEED: Spot[] = [["col:review", "review", rect(800, 0, 400, 600)], ...Array.from({ length: 20 }, (_, i): Spot => [`n${i}`, "review", rect(810, 50 + i * 90, 380, 80)])];
const DONE: Spot[] = [["col:done", "done", rect(800, 610, 400, 300)], ["d0", "done", rect(810, 660, 380, 80)]];
const BOARD: Spot[] = [...NEED, ...DONE];

test("a drop on Done's header goes to Done, though a Need me card scrolled out of sight lies there", () => {
  expect(over(BOARD, { x: 1000, y: 625 })).toBe("col:done");
});

test("a drop on a Done card goes to that card", () => {
  expect(over(BOARD, { x: 1000, y: 690 })).toBe("d0");
});

test("Need me keeps what is dropped on it: a card in view, and its header", () => {
  expect(over(BOARD, { x: 1000, y: 100 })).toBe("n0");
  expect(over(BOARD, { x: 1000, y: 20 })).toBe("col:review");
});

test("a drop on Need me's calm row stays there, not on the nearest card", () => {
  expect(over([["col:review", "review", rect(800, 0, 400, 60)], ["col:done", "done", rect(800, 70, 400, 300)], ["d0", "done", rect(810, 120, 380, 80)]], { x: 1000, y: 40 })).toBe("col:review");
});

test("a keyboard drag onto Done lands in Done, not on a hidden Need me card", () => {
  // Exactly over the hidden n7 (680 to 760), as ArrowRight can put it.
  expect(over(BOARD, null, rect(810, 680, 380, 80))).toBe("d0");
});
