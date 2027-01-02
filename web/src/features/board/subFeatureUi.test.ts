// The board's side of sub-features and "Show on board": which cards show (onBoard via searchBoard), the card's
// "Part of" / "Task of" chips, the working line's "· N sub-features running", and the Part of hover texts.
import { expect, test } from "bun:test";
import { familyLineText, partChip } from "./cardState";
import { linkHints } from "../../lib/linkHints";
import { groupByColumn } from "./columns";
import { searchBoard, textMatch, unseenFound } from "../ticket/toolTickets";

const tk = (id: string, x: Record<string, unknown> = {}) => ({ id, title: id, body: "", status: "review", createdAt: `2026-11-10T10:0${id.length}:00Z`, updatedAt: "2026-11-10T10:00:00Z", ...x });

const board = () => [
  tk("M", { title: "AI Outreach", main: true }),
  tk("S", { title: "Review my Linear mentions", main: true, partOf: "M" }),
  tk("ST", { title: "Linear task", tool: true, partOf: "S" }),
  tk("T1", { title: "Draft follow-up emails", tool: true, partOf: "M", showOnBoard: true }),
  tk("T2", { title: "Check reply rates", tool: true, partOf: "M" }),
];

test("a task shown on the board is a card like any other; hidden tasks are not", () => {
  const { shown, via } = searchBoard(board() as any[], () => true);
  expect(shown.map((t) => t.id).sort()).toEqual(["M", "S", "T1"]);
  expect(via.size).toBe(0);
  expect(groupByColumn(shown as any).get("review")!.length).toBe(3);
});

test("search: a shown task matches as itself, a hidden one through its main card", () => {
  const all = board() as any[];
  const r = searchBoard(all, (t) => t.title.includes("Draft"), () => true, true);
  expect(r.shown.map((t) => t.id)).toEqual(["T1"]);
  expect(r.via.size).toBe(0);
  const r2 = searchBoard(all, (t) => t.title.includes("reply rates"), () => true, true);
  expect(r2.shown.map((t) => t.id)).toEqual(["M"]);
  expect(r2.via.get("M")).toBe("Check reply rates");
  // A sub-feature's hidden task leads to the sub-feature's card, not the parent's.
  const r3 = searchBoard(all, (t) => t.title === "Linear task", () => true, true);
  expect(r3.shown.map((t) => t.id)).toEqual(["S"]);
  // Filters treat a shown task like any card.
  const r4 = searchBoard(all, () => true, (t) => !!t.tool);
  expect(r4.shown.map((t) => t.id)).toEqual(["T1"]);
});

test("search: the exact ID names the card its column shows first", () => {
  const all = board() as any[];
  const find = (q: string, keep = (_: any) => true) => searchBoard(all, (t) => textMatch(t, q), keep, true, q);
  expect(find("s").lead).toBe("S");
  expect(find("t1").lead).toBe("T1");
  const hidden = find("t2");
  expect([hidden.shown.map((t) => t.id), hidden.lead, hidden.via.get("M")]).toEqual([["M"], "M", "Check reply rates"]);
  // Not a whole ID, no such ID, and a card the filters hide.
  expect([find("t").lead, find("t9").lead, find("s", () => false).lead]).toEqual([null, null, null]);
});

test("turning Show on board off hides the card again", () => {
  const all = board().map((t) => (t.id === "T1" ? { ...t, showOnBoard: false } : t)) as any[];
  expect(searchBoard(all, () => true).shown.map((t) => t.id).sort()).toEqual(["M", "S"]);
});

test("card chips: Part of on a sub-feature, Task of with its note on a shown task", () => {
  expect(partChip({ main: true, subFeatureOf: { id: "M", title: "AI Outreach" } })).toEqual({ kind: "sub", text: "Part of AI Outreach", parent: { id: "M", title: "AI Outreach" } });
  expect(partChip({ tool: true, showOnBoard: true, mainTicket: { id: "M", title: "AI Outreach" } })).toEqual({
    kind: "task", text: "Task of AI Outreach", parent: { id: "M", title: "AI Outreach" }, note: "Shown on board · questions go to AI Outreach",
  });
  expect(partChip({ tool: true, mainTicket: { id: "M", title: "AI Outreach" } })).toBeNull();
  expect(partChip({ main: true })).toBeNull();
});

test("working line adds the sub-features running", () => {
  const line = { text: "Draft follow-up emails", tone: "work" };
  expect(familyLineText(line, { running: ["a"], working: ["a", "b"] })).toBe("Draft follow-up emails");
  expect(familyLineText(line, { running: ["a"], working: ["a", "S"], subFeaturesRunning: 1 })).toBe("Draft follow-up emails · 1 sub-feature running");
  // Only sub-features work: the line says so instead of naming one.
  expect(familyLineText({ text: "S", tone: "work" }, { running: [], working: ["S", "S2"], subFeaturesRunning: 2 })).toBe("2 sub-features running");
  // A step waiting on the user keeps its words.
  expect(familyLineText({ text: "Login test needs you", tone: "warn" }, { running: [], working: ["S"], subFeaturesRunning: 1 })).toBe("Login test needs you · 1 sub-feature running");
});

test("Part of hover texts say what will happen, in plain words", () => {
  expect(linkHints({ main: true }, "linked", 13).unlink).toBe("Stays its own work on the board, with its 13 tasks");
  expect(linkHints({ tool: true }, "linked", 0).unlink).toBe("Becomes its own work on the board");
  expect(linkHints({ tool: true }, "plan", 0).unlink).toContain("out of that ticket's plan");
  expect(linkHints({ main: true }, null, 1).link).toContain("sub-feature");
  for (const h of [linkHints({ main: true }, "linked", 2), linkHints({ tool: true }, "chat", 0), linkHints({}, null, 0)]) {
    for (const s of Object.values(h)) expect(s).not.toMatch(/tool ticket|main ticket|\btree\b|worktree/i);
  }
});

// The same rule as the server's Done search (done_search in data/src/index/scope.rs): change both.
test("search: titles and descriptions match words in any order", () => {
  const t = (title: string, body = "") => ({ id: "t_1", title, body }) as any;
  const hit = (title: string, q: string, body = "") => textMatch(t(title, body), q);
  expect(hit("Wedding page for Mia", "page wedding")).toBe(true);
  expect(hit("Wedding page for Mia", "mia  wed")).toBe(true);
  expect(hit("新家厨房和衣柜报价", "衣柜 厨房")).toBe(true);
  // As typed: anywhere, also in the middle of a word and in the description.
  expect(hit("Wedding page", "edding pa")).toBe(true);
  expect(hit("Mia", "wedding page", "The wedding page")).toBe(true);
  expect(hit("Mia", "page wedding", "The wedding page")).toBe(true);
  expect(hit("Wedding", "page wedding", "The page")).toBe(false);
  // A word's middle, scattered letters, and words that only run together don't count.
  expect(hit("Backoffice mockup", "mockup office")).toBe(false);
  expect(hit("Print the menu", "in menu")).toBe(false);
  expect(hit("Mockup", "mock up")).toBe(false);
});

test("search: what is left to load leaves out every card already held, whichever way it came", () => {
  const card = (n: number, x: object = {}) => ({ id: `t_${n}`, title: `Cake ${n}`, body: "", status: "done", order: n, tags: ["shop"], ...x }) as any;
  const page = Array.from({ length: 100 }, (_, i) => card(i));
  const main = card(200, { title: "Party", main: true });
  const task = card(201, { title: "Cake for the party", tool: true, partOf: "t_200", tags: [] });
  // Its own page, a held card further down, a main ticket shown for its hidden task; not an open card or another tag's.
  const held = [card(5), card(110), card(300, { status: "review" }), card(301, { title: "Tea" }), card(302, { tags: ["home"] })];
  expect(unseenFound({ tickets: [...page, main, task], matched: 120 }, held, "cake", ["shop"])).toBe(18);
  expect(unseenFound({ tickets: page, matched: 100 }, [], "cake", [])).toBe(0);
  expect(unseenFound({ tickets: page }, [], "cake", [])).toBe(0);
  // Tags alone: every card that has one.
  expect(unseenFound({ tickets: page, matched: 120 }, held, "", ["shop"])).toBe(18);
});

test("board search finds description words in either order within one field", () => {
  const t = { id: "t_1", title: "Supply", body: "Order a cake", status: "done", createdAt: "" };
  for (const q of ["order cake", "cake order", "ake"]) expect(textMatch(t, q)).toBe(true);
  for (const q of ["zebra invoice", "ake order", "supply cake"]) expect(textMatch(t, q)).toBe(false);
  expect(textMatch({ ...t, body: "新家厨房和衣柜报价" }, "衣柜 厨房")).toBe(true);
});
