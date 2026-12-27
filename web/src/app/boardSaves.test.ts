// Saving moved boards (boardSaves.ts): shown at once, saved one after the other, and put back when a save fails.
import { expect, test } from "bun:test";
import { lineOf, moveOf, regrouped, stepped } from "../lib/boardOrder";
import { boardSaves } from "./boardSaves";

type B = { slug: string; lessUsed?: boolean };
const words = (l: B[]) => lineOf(l).map((s) => s || "|").join(" ");
function setup() {
  let list: B[] = [{ slug: "a" }, { slug: "b" }, { slug: "c" }];
  const calls: { order: string[]; lessUsed?: boolean; done: () => void; fail: () => void }[] = [];
  const failed: string[] = [];
  let reloads = 0;
  const saves = boardSaves<B>({
    read: () => list, show: (l) => { list = l; }, reload: () => { reloads++; }, failed: (_, m) => { failed.push(m.slug); },
    save: ({ order, lessUsed }) => new Promise<void>((done, no) => calls.push({ order, lessUsed, done, fail: () => no(new Error("no")) })),
  });
  return {
    saves, calls, failed, shown: () => words(list), reloads: () => reloads, tick: () => Bun.sleep(0),
    up: (s: string) => saves.move(moveOf(lineOf(list), stepped(lineOf(list), s, -1)!, s)!),
    low: (s: string) => saves.move(moveOf(lineOf(list), regrouped(lineOf(list), s), s)!),
  };
}

test("a move shows at once; the next one waits for its save", async () => {
  const t = setup();
  t.up("c");
  t.up("c");
  expect([t.shown(), t.calls.length]).toEqual(["c a b |", 1]);
  t.calls[0].done();
  await t.tick();
  expect(t.calls.map((c) => c.order.join())).toEqual(["a,c,b", "c,a,b"]);
  expect(t.reloads()).toBe(0);
  t.calls[1].done();
  await t.tick();
  expect([t.shown(), t.reloads()]).toEqual(["c a b |", 1]);
});

test("a failed save puts the list back, says so once and drops the moves made on top", async () => {
  const t = setup();
  t.up("b");
  t.low("a");
  t.up("c");
  expect(t.shown()).toBe("c b | a");
  t.calls[0].done();
  await t.tick();
  expect(t.calls[1]).toMatchObject({ order: ["b", "c", "a"], lessUsed: true });
  t.calls[1].fail();
  await t.tick();
  expect([t.shown(), t.failed.join(), t.calls.length, t.reloads()]).toEqual(["b a c |", "a", 2, 1]);
});

test("a list read during a save keeps the move and brings a new board", async () => {
  const t = setup();
  const early = t.saves.reading();
  t.up("c");
  const during = t.saves.reading();
  const old: B[] = [{ slug: "a" }, { slug: "b" }, { slug: "c" }, { slug: "new" }];
  expect(words(early(old))).toBe("a c b new |");
  t.calls[0].done();
  await t.tick();
  // It left before the save was done and comes after it.
  expect(words(during(old))).toBe("a c b new |");
  expect(words(t.saves.reading()(old))).toBe("a b c new |");
  // Left before the move was even made, answered after its save.
  expect(words(early(old))).toBe("a c b new |");
});
