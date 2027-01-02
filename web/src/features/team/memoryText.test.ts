import { expect, test } from "bun:test";
import type { MemoryChange, MemoryFact, MemoryRule } from "../../lib/api";
import { byTopic, changedBy, changeText, countText, foundText, inMemory, landed, openedText, sourceText } from "./memoryText";

const change = (kind: MemoryChange["kind"], over: Partial<MemoryChange> = {}): MemoryChange => ({ id: "c", at: "2026-12-20T10:00:00.000Z", kind, slug: "b", text: "Look twice", old: [], undo: true, ...over });

test("where a line came from", () => {
  expect(sourceText({ source: { kind: "user" }, date: null })).toBe("You wrote it");
  expect(sourceText({ source: { kind: "ticket" }, date: "2026-12-17" })).toBe("Your correction, 17 Dec");
  // An AI may have chosen to save it: the line doesn't say that the user said it.
  expect(sourceText({ source: { kind: "chat" }, date: "2026-12-17" })).toBe("Saved from a chat, 17 Dec");
  expect(sourceText({ source: { kind: "teammate", by: "qa" }, date: null })).toBe("From @qa");
  expect(sourceText({ source: { kind: "older" }, date: "2026-11-01" })).toBe("Saved earlier, 1 Nov");
  expect([0, 1, 6].map((n) => openedText(n))).toEqual(["not opened yet", "opened once", "opened 6 times"]);
});

test("what a search found, and on which side", () => {
  expect([countText(1, "rule"), countText(0, "fact")]).toEqual(["1 rule", "0 facts"]);
  expect([foundText(2, 1), foundText(0, 4), foundText(0, 0)]).toEqual(["3 found: 2 on this board, 1 for all boards", "4 found: 4 for all boards", "Nothing found."]);
});

test("a line that came back or changed sides has landed, one that went has not", () => {
  const r = (id: string, scope: "board" | "all") => ({ id, kind: "rule", scope }) as MemoryRule;
  const at = (...rules: MemoryRule[]) => ({ rules, facts: [] });
  expect(landed(at(r("a", "board"), r("b", "board")), at(r("a", "all"), r("c", "board"))).map((l) => l.id)).toEqual(["a", "c"]);
  expect(landed(at(r("a", "board")), at())).toEqual([]);
});

test("search and topics ignore capitals", () => {
  expect(inMemory("STONE", "Stone tops", "")).toBe(true);
  expect(inMemory("wood", "Stone tops")).toBe(false);
  const f = (id: string, topic: string) => ({ id, topic }) as MemoryFact;
  expect(byTopic([f("1", "Prices"), f("2", "Shop"), f("3", "prices")]).map(([t, l]) => [t, l.map((x) => x.id)])).toEqual([["Prices", ["1", "3"]], ["Shop", ["2"]]]);
});

test("what a change did and who did it", () => {
  expect(changeText(change("merged", { old: ["a", "b", "c"] }))).toBe("Merged 3 lines into “Look twice”");
  expect(changeText(change("moved", { text: "", moved: ["x"] }))).toBe("Made the oldest rule a fact");
  expect(changeText(change("sharpened"))).toBe("Changed to “Look twice”");
  // Only who gets it changed: the same words aren't shown as new ones.
  expect(changeText(change("edited", { old: ["Look twice"] }))).toBe("Changed “Look twice”");
  expect(changeText(change("edited", { old: ["Look once"] }))).toBe("Changed to “Look twice”");
  expect(changedBy(change("merged", { by: "claude" }))).toBe("Clean-up");
  expect(changedBy(change("added", { by: "you" }))).toBe("You, on this page");
  expect(changedBy(change("saved", { by: "chat" }))).toBe("Saved from a chat");
  expect(changedBy(change("saved", { by: "board" }))).toBe("");
});

test("Memory finds words in either order, across a fact, and still matches literal fragments", () => {
  const rule = "Check each page at phone width.";
  expect(inMemory("phone page", rule)).toBe(true);
  expect(inMemory(" page pho ", rule)).toBe(true);
  expect(inMemory("price oat bak", "Oat loaf", "Baked daily", "Prices")).toBe(true);
  expect(inMemory("age phone", rule)).toBe(false);
  expect(inMemory(" one wid ", rule)).toBe(true);
  expect(inMemory(" hone ", rule)).toBe(true);
  expect(inMemory("   ", rule)).toBe(true);
});
