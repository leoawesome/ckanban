import { expect, test } from "bun:test";
import { huddleTicket, learnedCount, learnedLines, learnedRowText, learnedSource, learnedTag, learnedTitle } from "./learnedText";

const note = (text: string, by = "you", huddle: string | null = null) => ({ text, by, date: "2026-11-18", huddle });
const many = (n: number) => Array.from({ length: n }, (_, i) => note(`line ${i}`));

test("the count is what a helper is told: both scopes, the first 30 of each", () => {
  expect(learnedCount(undefined, 30)).toBe(0);
  expect(learnedCount({ general: [note("a", "reviewer", "h_1")], repo: [note("b")] }, 30)).toBe(2);
  expect(learnedCount({ general: many(35), repo: many(31) }, 30)).toBe(60);
  expect(learnedCount({ general: many(3), repo: [] }, 2)).toBe(2);
});

test("lines past the cap are listed but marked not sent", () => {
  const lines = learnedLines({ general: many(32), repo: [] }, "general", 30);
  expect(lines.length).toBe(32);
  expect(lines.filter((l) => l.sent).length).toBe(30);
  expect(lines[30]).toMatchObject({ at: 30, sent: false, scope: "general" });
  expect(learnedLines(undefined, "repo", 30)).toEqual([]);
});

test("row, title and gallery tag words", () => {
  expect(learnedRowText(0)).toBe("Nothing yet");
  expect(learnedRowText(1)).toBe("1 thing");
  expect(learnedRowText(3)).toBe("3 things");
  expect(learnedTitle("blast-radius", 3)).toBe("@blast-radius learned 3 things");
  expect(learnedTitle("qa", 0)).toBe("@qa hasn't learned anything yet");
  expect(learnedTag(0)).toBeNull();
  expect(learnedTag(4)).toBe("Learned 4");
});

test("each line says where it came from", () => {
  expect(learnedSource(note("x"))).toBe("You wrote this");
  expect(learnedSource(note("x", "blast-radius", "h_1"))).toBe("From a huddle · 18 Nov");
  expect(learnedSource({ text: "x", by: "reviewer", date: null, huddle: null })).toBe("From @reviewer");
});

test("a huddle link finds its ticket on this board only", () => {
  const huddles = [{ id: "h_1", hostTicket: "t_a" }];
  const recent = [{ board: "kanban", huddle: "h_2", ticket: "t_b" }, { board: "other", huddle: "h_3", ticket: "t_c" }];
  expect(huddleTicket("h_1", huddles, recent, "kanban")).toBe("t_a");
  expect(huddleTicket("h_2", huddles, recent, "kanban")).toBe("t_b");
  expect(huddleTicket("h_3", huddles, recent, "kanban")).toBeNull();
});
