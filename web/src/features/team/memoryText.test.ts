import { expect, test } from "bun:test";
import type { MemoryChange, MemoryFact } from "../../lib/api";
import { byTopic, changedBy, changeText, inMemory, openedText, sourceText } from "./memoryText";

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
