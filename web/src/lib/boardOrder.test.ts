// Board order (web/src/lib/boardOrder.ts): main boards first, then Less used, each group in the server's order;
// only main boards get the 1…9 keys. Moving one board: by a drag, a step or a change of group.
import { expect, test } from "bun:test";
import { applyMove, digitBoards, draggedTo, LESS_USED, lineOf, moveOf, orderBoards, placeIn, regrouped, stepped } from "./boardOrder";

const b = (slug: string, lessUsed?: boolean) => ({ slug, lessUsed });
const words = (line: string[] | null) => line?.map((s) => s || "|").join(" ");
const boards = [b("a"), b("b"), b("c"), b("x", true), b("y", true)];
const line = lineOf(boards);

test("Less used boards go last and keep their order; boards without the field are main boards", () => {
  const order = orderBoards([b("a"), b("hyrox", true), b("c", false), b("bookshelf", true), b("e")]).map((x) => x.slug);
  expect(order).toEqual(["a", "c", "e", "hyrox", "bookshelf"]);
});

test("1…9 reach main boards only, at most nine", () => {
  expect(digitBoards([b("a"), b("low", true), b("c")]).map((x) => x.slug)).toEqual(["a", "c"]);
  const many = Array.from({ length: 12 }, (_, i) => b(`m${i}`));
  expect(digitBoards(many)).toHaveLength(9);
});

test("a step stays in the group; the other group is entered at its near end", () => {
  expect(words(line)).toBe("a b c | x y");
  expect(words(stepped(line, "b", -1))).toBe("b a c | x y");
  expect([stepped(line, "a", -1), stepped(line, "c", 1), stepped(line, "x", -1), stepped(line, "y", 1)]).toEqual([null, null, null, null]);
  expect(words(regrouped(line, "a"))).toBe("b c | a x y");
  expect(words(regrouped(line, "y"))).toBe("a b c y | x");
  expect(placeIn(line, "y")).toEqual({ at: 2, of: 2, low: true });
});

test("what is saved: the whole order, and the group only when it changed", () => {
  expect(moveOf(line, line, "a")).toBeNull();
  expect(moveOf(line, stepped(line, "b", -1)!, "b")).toEqual({ slug: "b", order: ["b", "a", "c", "x", "y"] });
  expect(moveOf(line, regrouped(line, "a"), "a")).toEqual({ slug: "a", order: ["b", "c", "a", "x", "y"], lessUsed: true });
});

test("the list after a move; a board made meanwhile stays last of the main ones, a deleted one stays gone", () => {
  const move = moveOf(line, regrouped(line, "a"), "a")!;
  expect(words(lineOf(applyMove(boards, move)))).toBe("b c | a x y");
  expect(words(lineOf(applyMove([b("a"), b("new"), b("c"), b("y", true)], move)))).toBe("c new | a y");
});

test("a dragged row passes a row at its middle, and a folded header as soon as it reaches it", () => {
  const h = new Map([["a", 50], ["b", 50], ["c", 50], [LESS_USED, 40], ["x", 50], ["y", 50]]);
  const at = (middle: number, slug = "a", from = line, folded = false) => words(draggedTo(from, slug, middle, h, folded));
  expect([at(25), at(74), at(76), at(9999), at(-50, "c")]).toEqual(["a b c | x y", "a b c | x y", "b a c | x y", "b c | x y a", "c a b | x y"]);
  // Back over the same row it has just passed: it doesn't swing.
  expect(at(76, "a", draggedTo(line, "a", 76, h, false))).toBe("b a c | x y");
  const shut = lineOf(boards.slice(0, 3));
  expect([at(148, "c", shut, true), at(152, "c", shut, true), at(152, "c", shut)]).toEqual(["a b c |", "a b | c", "a b c |"]);
});
