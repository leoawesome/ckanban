import { describe, expect, test } from "bun:test";
import type { ClaudeAccount, ClaudeAccountsState } from "../../lib/api/types/claudeAccounts";
import type { UsageResult } from "../usage/usage";
import {
  accountsLine, deskStepText, handoverNote, everyoneResting, filterMates, handleHint, jobOff, leavesText, newDefault, nobodyCanWork, nowhereText, placeNote, placesNote, placeState,
  sourceText, startTakers, teamOrder, whereWords, type MateFacts, type PlaceFacts,
} from "./teamPageText";

const clock = (iso: string) => iso.slice(11, 16);
const NOW = Date.parse("2026-12-17T10:00:00Z");
const mate = (name: string, over: Partial<MateFacts> = {}): MateFacts => ({
  name, isDefault: false, canWork: true, restsTill: null, why: null,
  counts: { desks: 0, visiting: 0, meetings: 0, tasks: 0, needsYou: 0 }, ...over,
});
const place = (over: Partial<PlaceFacts>): PlaceFacts => ({ kind: "desk", state: "working", note: null, step: null, steps: null, restsTill: null, ...over });

describe("the list", () => {
  test("default first, then A to Z", () => {
    expect(teamOrder([mate("qa"), mate("scout", { isDefault: true }), mate("blast-radius")]).map((m) => m.name)).toEqual(["scout", "blast-radius", "qa"]);
  });
  test("Busy, Resting and the find box", () => {
    const list = [mate("a", { counts: { desks: 1, visiting: 0, meetings: 0, tasks: 0, needsYou: 0 } }), mate("b", { canWork: false }), mate("qa", { does: "Runs the tests" })];
    expect(filterMates(list, "busy", "").map((m) => m.name)).toEqual(["a"]);
    expect(filterMates(list, "rest", "").map((m) => m.name)).toEqual(["b"]);
    expect(filterMates(list, "all", "@qa").map((m) => m.name)).toEqual(["qa"]);
    expect(filterMates(list, "all", "tests").map((m) => m.name)).toEqual(["qa"]);
  });
  test("everyone resting and nobody can work yet", () => {
    expect(everyoneResting([mate("a")], clock, NOW)).toBeNull();
    expect(everyoneResting([mate("a", { canWork: false, restsTill: "2026-12-17T16:00:00Z" }), mate("b", { canWork: false })], clock, NOW)).toContain("@a is back first, at 16:00");
    expect(nobodyCanWork([mate("a", { canWork: false })])).toBe(true);
    expect(nobodyCanWork([mate("a", { canWork: false, restsTill: "2026-12-17T16:00:00Z" })])).toBe(false);
    expect(nobodyCanWork([])).toBe(false);
  });
  test("a row's right side counts desks and meetings", () => {
    const w = whereWords(mate("a", { counts: { desks: 2, visiting: 0, meetings: 2, tasks: 0, needsYou: 0 } }), clock, NOW);
    expect(JSON.stringify(w)).toContain("2 desks, 2 meetings");
  });
});

describe("a teammate's page", () => {
  test("places say what they are doing", () => {
    expect(placeNote(place({ since: "2026-12-17T09:48:00Z" }), clock, NOW)).toBe("Working, 12 min");
    expect(placeNote(place({ state: "need" }), clock, NOW)).toBe("Needs your answer");
    expect(placeNote(place({ state: "done", note: "Ready for review" }), clock, NOW)).toBe("Ready for review");
    expect(placeState(place({ state: "pick" }))).toBe("choose");
  });
  test("several places explain their separate conversations", () => {
    expect(placesNote([place({}), place({ kind: "meeting" })])).toBe("1 desk and 1 meeting. Each has its own conversation, so answers in one stay there.");
    expect(placesNote([place({})])).toBeNull();
  });
  test("nowhere: jobs run by themselves, or free to ask over", () => {
    expect(nowhereText(mate("scout", { jobs: [{ id: "alerts" }] }), clock, NOW)).toBe("On no desk. Its jobs run by themselves.");
    expect(nowhereText(mate("qa"), clock, NOW)).toContain("@qa");
  });
});

describe("the hand-over", () => {
  const items = [
    { key: "job:a", suggested: "blast-radius", takers: ["blast-radius", "scout"] },
    { key: "desk:b", suggested: "blast-radius", takers: ["blast-radius", "scout"] },
    { key: "desk:c", suggested: null, takers: ["qa"] },
  ];
  test("starts from the suggestion, else the first who may", () => {
    expect(startTakers(items)).toEqual({ "job:a": "blast-radius", "desk:b": "blast-radius", "desk:c": "qa" });
  });
  test("a new default picked first takes everything it may", () => {
    // Deleting the default: the user picks @scout as the new default, and the words say "Everything goes to @scout".
    expect(startTakers(items, {}, "scout")).toEqual({ "job:a": "scout", "desk:b": "scout", "desk:c": "qa" });
  });
  test("what the user picked wins over the new default", () => {
    expect(startTakers(items, { "job:a": "blast-radius" }, "scout")["job:a"]).toBe("blast-radius");
  });
  test("a desk says where it stands", () => {
    expect(deskStepText({ status: "review", state: "done", running: false })).toBe("Ready for review");
    expect(deskStepText({ status: "review", state: "need", running: false })).toBe("Needs your answer");
    expect(deskStepText({ status: "in_progress", running: true })).toBe("Working now");
    expect(deskStepText({ status: "in_progress", running: false, step: 2, steps: 5 })).toBe("From step 3 of 5");
    expect(deskStepText({ status: "planning", running: false })).toBe("Planning");
    expect(deskStepText({ status: "backlog", running: false })).toBe("Not started yet");
  });
  test("what it leaves", () => {
    const visit = (answers: boolean, unanswered = 0) => ({ answers, unanswered });
    expect(leavesText(0, [])).toBeNull();
    expect(leavesText(1, [visit(true), visit(true)])).toBe("It still takes part in 1 meeting and answers at 2 desks it visits, then it is gone.");
    expect(leavesText(2, [])).toBe("It still takes part in 2 meetings, then it is gone.");
    expect(leavesText(0, [visit(false, 1)])).toBe("1 message waits for it and gets no answer. Take it back, or ask someone else.");
    expect(leavesText(0, [visit(true, 1), visit(false, 2)])).toBe("It still answers at 1 desk it visits, then it is gone. 3 messages wait for it and get no answer. Take them back, or ask someone else.");
  });
});

test("words: handle hint and where a line came from", () => {
  expect(handleHint("scout", null)).toBe("Write @scout to call them");
  expect(sourceText({ kind: "user" })).toBe("You wrote this");
  expect(sourceText({ kind: "teammate", by: "qa" })).toBe("From @qa");
});

test("a job for all boards isn't offered to somebody of one board, nor outside text to one who can't read it", () => {
  const one = { scope: "board", outsideJobs: { can: true, why: null } }, all = { ...one, scope: "global" };
  expect(jobOff(one, { kind: "alerts", scope: "global" })).toBe("Only on this board, and this job is for all boards");
  expect(jobOff(one, { kind: "small", scope: "global" })).toContain("Only on this board");
  expect([jobOff(one, { kind: "small", scope: "board" }), jobOff(one, { kind: "schedule", scope: "board" }), jobOff(all, { kind: "alerts", scope: "global" })]).toEqual([undefined, undefined, undefined]);
  expect(jobOff({ scope: "global", outsideJobs: { can: false, why: "Codex can't." } }, { kind: "small", scope: "board" })).toBe("Codex can't.");
});

describe("the accounts under Runs on", () => {
  const use = (five: number, week: number): UsageResult => ({
    windows: [{ key: "five_hour", label: "5-hour", percent: five, resetsAt: null }, { key: "seven_day", label: "Week", percent: week, resetsAt: null }],
    fetchedAt: "2026-12-17T10:00:00Z",
  }) as UsageResult;
  // As the server sends it: A's own use is never in the list, it is GET /api/usage.
  const a: ClaudeAccount = { id: "default", name: "A", email: null, signedIn: null, usage: null };
  const b: ClaudeAccount = { id: "b", name: "B", email: null, signedIn: true, usage: use(61, 40) };
  const state = (over: Partial<ClaudeAccountsState> = {}): ClaudeAccountsState => ({ accounts: [a, b], active: "default", chrome: "default", home: "default", auto: true, ...over });

  test("both accounts show their use, each by name", () => {
    expect(accountsLine(null, state(), use(23, 12))).toBe("2 accounts: A 23% used, B 61% used. Moves to the other when one runs out.");
  });
  test("the pinned account shows its use, A too", () => {
    expect(accountsLine({ id: "default", name: "A" }, state(), use(23, 12))).toBe("Only A, 23% used");
    expect(accountsLine({ id: "b", name: "B" }, state(), use(23, 12))).toBe("Only B, 61% used");
  });
  test("the fullest limit counts: a spent week is not hidden behind a fresh 5 hours", () => {
    expect(accountsLine({ id: "default", name: "A" }, state(), use(3, 96))).toBe("Only A, 96% used");
  });
  test("no promise to move when switching by itself is off; a signed-out account says so", () => {
    expect(accountsLine(null, state({ auto: false, accounts: [a, { ...b, signedIn: false }] }), use(23, 12))).toBe("2 accounts: A 23% used, B signed out.");
  });
  test("without numbers it names them only; one account says nothing", () => {
    expect(accountsLine(null, state({ accounts: [a, { ...b, usage: null }] }), null)).toBe("2 accounts: A and B. Moves to the other when one runs out.");
    expect(accountsLine(null, state({ accounts: [a] }), use(23, 12))).toBeNull();
    expect(accountsLine(null, null, null)).toBeNull();
  });
});

describe("a row of Who takes over", () => {
  const alerts = { note: "Alerts, for all boards", board: null, boardName: null };
  const morning = { note: "Every day at 08:00", board: "trial", boardName: "Trial" };
  test("a job of every board names no board (it used to say null)", () => {
    expect(handoverNote(alerts, [alerts, morning], false)).toBe("Alerts, for all boards");
  });
  test("a board's job names its board only next to others", () => {
    expect(handoverNote(morning, [alerts, morning], false)).toBe("Every day at 08:00 · Trial");
    expect(handoverNote(morning, [morning], false)).toBe("Every day at 08:00");
  });
});

test("the new default is the one picked while it can be, else the suggested one", () => {
  const d = { suggested: "otter", takers: ["otter", "fox"] };
  expect([newDefault(d, "fox"), newDefault(d, "gone"), newDefault(d, null), newDefault(null, "fox")]).toEqual(["fox", "otter", "otter", null]);
  // What was to go to the one who is gone goes to the new one.
  expect(startTakers([{ key: "small", suggested: "fox", takers: ["fox", "otter"] }], { small: "gone" }, newDefault(d, "gone"))).toEqual({ small: "otter" });
});
