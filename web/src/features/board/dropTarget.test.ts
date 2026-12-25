import { expect, test } from "bun:test";
import type { ClientRect, CollisionDetection } from "@dnd-kit/core";
import { collisionSeen, REACH_PX, tileNear } from "./dropTarget";

const rect = (left: number, top: number, width: number, height: number): ClientRect => ({ left, top, width, height, right: left + width, bottom: top + height });
type Spot = [id: string, column: string, rect: ClientRect];
/** What a drag lands on with these drop spots, at this pointer (null: a keyboard drag with the card at `card`). */
function over(spots: Spot[], pointerCoordinates: { x: number; y: number } | null, card = rect((pointerCoordinates?.x ?? 0) - 150, (pointerCoordinates?.y ?? 0) - 40, 300, 80), seen = (_: { x: number; y: number }) => true) {
  const args = {
    active: { id: "dragged" }, collisionRect: card, pointerCoordinates,
    droppableRects: new Map(spots.map(([id, , r]) => [id, r])),
    droppableContainers: spots.map(([id, column]) => ({ id, disabled: false, data: { current: { column } } })),
  } as unknown as Parameters<CollisionDetection>[0];
  return collisionSeen(seen)(args)[0]?.id;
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

test("a card let go on empty space, far from every tile, has no target", () => {
  expect(over(BOARD, { x: 1000, y: 1110 })).toBeUndefined(); // 200px under Done
  expect(over(BOARD, { x: 600, y: 300 })).toBeUndefined(); // 200px left of Need me
});

test("just beside a tile still counts as that tile, and only that near", () => {
  expect(over(BOARD, { x: 1000, y: 918 })).toBe("col:done");
  expect(over(BOARD, { x: 792, y: 100 })).toBe("col:review");
  expect(over(BOARD, { x: 1000, y: 910 + REACH_PX + 1 })).toBeUndefined();
});

test("in the gap between two tiles the nearer one takes the drop", () => {
  expect(over(BOARD, { x: 1000, y: 602 })).toBe("col:review");
  expect(over(BOARD, { x: 1000, y: 608 })).toBe("col:done");
});

test("a pointer on the top bar has no target, though In Progress lies hidden behind it", () => {
  const busy: Spot[] = [["col:in_progress", "in_progress", rect(12, -300, 366, 500)], ["p0", "in_progress", rect(22, 0, 346, 80)]];
  const underBar = (p: { y: number }) => p.y >= 56;
  expect(over(busy, { x: 200, y: 30 }, undefined, underBar)).toBeUndefined();
  expect(over(busy, { x: 200, y: 60 }, undefined, underBar)).toBe("p0");
});

test("a keyboard drag over nothing still takes the nearest card", () => {
  expect(over(BOARD, null, rect(200, 640, 380, 80))).toBe("d0");
});

test("the tile near a spot is the nearest within reach, else none", () => {
  const tiles = [{ id: "a", rect: rect(0, 0, 100, 100) }, { id: "b", rect: rect(0, 110, 100, 100) }];
  expect(tileNear({ x: 50, y: 107 }, tiles)?.id).toBe("b");
  expect(tileNear({ x: 50, y: 50 }, tiles)?.id).toBe("a");
  expect(tileNear({ x: 50, y: 300 }, tiles)).toBeUndefined();
});
