import { expect, test } from "bun:test";
import { bestMatch, findSnippet, fuzzyMatch, highlightRuns, rankTickets, type RankRow } from "./fuzzy";

type Row = RankRow & { id: string };

const row = (profile: string, title: string, extra: Partial<Row> = {}): Row => ({
  profile, id: `${profile}:${title}`, title, status: "backlog", running: false, updatedAt: "2026-01-01T00:00:00Z", ...extra,
});

test("fuzzyMatch prefers word-start substrings, then substrings, then letters in order", () => {
  const start = fuzzyMatch("Fix usage pill", "usa")!;
  const mid = fuzzyMatch("Causal graph", "usa")!;
  const loose = fuzzyMatch("u s a", "usa")!;
  expect(start.at).toEqual([4, 5, 6]);
  expect(start.score).toBeLessThan(mid.score);
  expect(mid.score).toBeLessThan(loose.score);
  expect(loose.at).toEqual([0, 2, 4]);
  expect(fuzzyMatch("board", "xyz")).toBeNull();
  expect(fuzzyMatch("anything", "  ")).toEqual({ score: 0, at: [] });
});

test("highlightRuns groups matched characters into runs", () => {
  expect(highlightRuns("Add usage", [4, 5, 6])).toEqual([
    { text: "Add ", hit: false }, { text: "usa", hit: true }, { text: "ge", hit: false },
  ]);
});

test("rankTickets puts the current board first within the same kind of match", () => {
  const rows = [row("other", "Usage report"), row("here", "Fix usage pill"), row("here", "u-s-a loose")];
  const ids = rankTickets(rows, "usa", "here").map((h) => h.row.id);
  expect(ids).toEqual(["here:Fix usage pill", "other:Usage report"]);
});

test("rankTickets without a query lists active tickets, current board and running first, then most recent", () => {
  const rows = [
    row("other", "old", { updatedAt: "2026-01-01T00:00:00Z" }),
    row("other", "new", { updatedAt: "2026-02-01T00:00:00Z" }),
    row("here", "done", { status: "done" }),
    row("here", "idle"),
    row("here", "busy", { status: "in_progress", running: true }),
  ];
  expect(rankTickets(rows, "", "here").map((h) => h.row.title)).toEqual(["busy", "idle", "new", "old"]);
});

test("rankTickets finds a word only in the result summary, with a snippet, below title matches", () => {
  const rows = [
    row("here", "Board polish", { summary: "Websocket reconnect no longer flakes." }),
    row("other", "Websocket reconnect"),
    row("here", "Wide layout", { body: "Live updates should use a websocket." }),
    row("here", "w-e-b-s-o-c-k-e-t letters"),
  ];
  const hits = rankTickets(rows, "websocket", "here");
  expect(hits.map((h) => h.row.title)).toEqual(["Websocket reconnect", "Board polish", "Wide layout"]);
  const snip = hits[1].snippet!;
  expect(snip.field).toBe("summary");
  expect(hits[1].at).toEqual([]);
  expect(snip.at.map((i) => snip.text[i]).join("")).toBe("Websocket");
  expect(hits[2].snippet!.field).toBe("body");
  expect(hits[0].snippet).toBeUndefined();
});

test("rankTickets lists titles that only hold the letters scattered when no ticket has the words, and says so", () => {
  const rows = [row("here", "Confirm Nango"), row("here", "Buy mangoes")];
  expect(rankTickets(rows, "mango", "here")).toEqual([{ row: rows[1], at: [4, 5, 6, 7, 8] }]);
  expect(rankTickets(rows.slice(0, 1), "mango", "here").map((h) => h.loose)).toEqual([true]);
});

test("rankTickets: a title with the typed words is a real match, also with spaces between them or in another order", () => {
  const rows = [row("here", "Hours for the holiday"), row("here", "Holiday hours on every page")];
  const hits = rankTickets(rows, "holiday  hours", "here");
  expect(hits.map((h) => [h.row.title, h.loose])).toEqual([["Holiday hours on every page", undefined], ["Hours for the holiday", undefined]]);
  expect(hits[0].at).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  // Only the letters of a word, or a word's middle, is not the word.
  expect(bestMatch("Print the menu", "in menu")!.score).toBeGreaterThan(0);
});

// The same cases as cmdbar.rs (chinese_words_are_found_inside_a_title).
test("Chinese words are found inside a title, in any order", () => {
  expect(bestMatch("普通手把也包了", "手把")!.score).toBe(-998);
  for (const q of ["厨房 衣柜", "衣柜 厨房"]) {
    expect(bestMatch("新家厨房和衣柜报价", q)).toEqual({ score: -1, at: [2, 3, 5, 6] });
    // Right after a Latin letter or a digit too.
    expect(bestMatch("L厨房, 2门衣柜", q)).toEqual({ score: -1, at: [1, 2, 7, 8] });
  }
  // English words still start a word.
  expect(bestMatch("Print the menu", "in menu")!.score).toBeGreaterThan(0);
  expect(bestMatch("Backoffice mockup", "mockup office")).toBeNull();
  expect(bestMatch("Office: one merged mockup", "mockup office")!.score).toBe(-1);
});

test("rankTickets puts the ticket with exactly the typed ID first", () => {
  const rows = [row("here", "t_1 is mentioned"), row("other", "Shop", { id: "t_1" })];
  expect(rankTickets(rows, " T_1 ", "here").map((h) => h.row.title)).toEqual(["Shop", "t_1 is mentioned"]);
});

test("rankTickets matches a PR number", () => {
  const rows = [row("here", "Something", { prUrl: "https://github.com/a/b/pull/123" }), row("here", "Other")];
  const hits = rankTickets(rows, "#123", "here");
  expect(hits.map((h) => h.row.title)).toEqual(["Something"]);
  expect(hits[0].snippet).toEqual({ field: "pr", text: "PR #123", at: [3, 4, 5, 6] });
});

test("findSnippet matches a phrase across whitespace and trims long text around it", () => {
  const text = `${"lorem ipsum ".repeat(20)}rate\n  limit handling ${"dolor sit ".repeat(20)}`;
  const m = findSnippet(text, "rate limit")!;
  expect(m.text.startsWith("…")).toBe(true);
  expect(m.text.endsWith("…")).toBe(true);
  expect(m.at.map((i) => m.text[i]).join("")).toBe("rate limit");
  expect(findSnippet("nothing here", "rate limit")).toBeNull();
});

test("description and summary words stay in one field and follow phrases", () => {
  const loose = row("here", "Supply", { body: "Order a cake" });
  const phrase = row("away", "Dessert", { body: "Order cake", summary: "Order the cake" });
  const title = row("away", "Order the cake");
  const split = row("here", "Order", { body: "Cake" });
  const summary = row("here", "Note", { summary: "Order a cake" });
  const find = (q: string) => rankTickets([loose, phrase, title, split, summary], q, "here");
  expect(find("order cake").map(h => h.row)).toEqual([title, phrase, loose, summary]);
  expect(find("order cake")[1].snippet?.field).toBe("body");
  expect(find("cake order").map(h => h.row)).toEqual([title, loose, summary, phrase]);
  expect(find("zebra invoice")).toEqual([]);
  expect(find("ake order")).toEqual([]);
  expect(findSnippet("新家厨房和衣柜报价", "衣柜 厨房")?.at).toEqual([2,3,5,6]);
});

test("plain excerpts keep literal signs and mark even a hidden address", () => {
  const text = "## **Now:**\n- _fresh_ *hot* `bread` [menu](https://shop.test/loaf)\n```txt\nCake\n```\nsnake_case 2 ** 3 *";
  const m = findSnippet(text, "cake")!;
  expect(m.text).toBe("Now: fresh hot bread menu Cake snake_case 2 ** 3 *");
  expect(m.at.map(i => m.text[i]).join("")).toBe("Cake");
  const address = findSnippet(text, "loaf")!;
  expect(address.at.map(i => address.text[i]).join("")).toBe("loaf");
});

test("a loose excerpt marks repeated words together, after a distant first hit", () => {
  const m = findSnippet("Order " + "far ".repeat(50) + "**Cake** to order a cake", "order cake")!;
  expect(m.at.map(i => m.text[i]).join("")).toBe("Cakeordercake");
});
