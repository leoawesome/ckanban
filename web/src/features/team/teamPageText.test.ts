import { describe, expect, test } from "bun:test";
import type { UsageResult } from "../usage/usage";
import {
  cardNow, cardTag, deskStepText, handoverNote, everyoneResting, filterMates, handleHint, jobNote, jobOff, leavesText, newDefault, nobodyCanWork, nowhereText, placeNote, placesNote, placeState, runsOnText,
  startTakers, stepsDone, stepText, teamOrder, whereWords, type MateFacts, type PlaceFacts,
} from "./teamPageText";

const clock = (iso: string) => iso.slice(11, 16);
const NOW = Date.parse("2026-12-17T10:00:00Z");
const mate = (name: string, over: Partial<MateFacts> = {}): MateFacts => ({
  name, isDefault: false, canWork: true, restsTill: null, why: null,
  counts: { desks: 0, visiting: 0, meetings: 0, tasks: 0, needsYou: 0 }, ...over,
});
const place = (over: Partial<PlaceFacts>): PlaceFacts => ({ kind: "desk", state: "working", note: null, step: null, steps: null, restsTill: null, ...over });

describe("a card", () => {
  const at = (over: object) => ({ desks: 0, visiting: 0, meetings: 0, tasks: 0, needsYou: 0, ...over });
  const on = (title: string, over: Partial<PlaceFacts> = {}) => ({ ...place(over), title });
  test("the tag counts its places and jobs, or says Free", () => {
    expect(cardTag(mate("a", { counts: at({ desks: 2 }), jobs: [{ id: "alerts" }] }))).toBe("2 desks, 1 job");
    expect(cardTag(mate("a"))).toBe("Free");
    expect(cardTag(mate("a", { canWork: false }))).toBeNull();
  });
  test("the line names one thing: what needs you first, then its work, then its jobs", () => {
    const busy = mate("a", { counts: at({ desks: 2 }) });
    expect(cardNow(busy, [on("Fix login"), on("Pick a colour", { state: "need" })], clock, NOW)).toBe("Needs you on “Pick a colour”");
    expect(cardNow(busy, [on("Fix login")], clock, NOW)).toBe("Working on “Fix login”");
    expect(cardNow(busy, null, clock, NOW)).toBe("Busy right now");
    expect(cardNow(mate("a", { jobs: [{ id: "s", kind: "schedule" }] }), null, clock, NOW)).toBe("Runs 1 schedule");
    expect(cardNow(mate("a"), null, clock, NOW)).toBe("Nothing right now");
    expect(cardNow(mate("a", { canWork: false, restsTill: "2026-12-17T16:00:00Z", counts: at({ desks: 1 }) }), [on("Fix login")], clock, NOW)).toContain("16:00");
  });
  test("a paused schedule doesn't count as running", () => {
    const paused = { id: "s1", kind: "schedule", title: "Plan posts", enabled: false }, on1 = { ...paused, id: "s2", enabled: true };
    const all = mate("a", { jobs: [paused, { ...paused, id: "s3" }] });
    expect(cardTag(all)).toBe("Free");
    expect(cardNow(all, null, clock, NOW)).toBe("Nothing right now");
    expect(whereWords(all, clock, NOW).where).toBeUndefined();
    expect(nowhereText(all, clock, NOW)).toContain("Free.");
    const some = mate("a", { jobs: [paused, on1, { id: "small", kind: "small", title: "Small jobs" }] });
    expect(cardTag(some)).toBe("2 jobs");
    expect(cardNow(some, null, clock, NOW)).toBe("Small jobs, and 1 schedule");
    expect(whereWords(some, clock, NOW).where).toBe("2 jobs");
    expect(nowhereText(some, clock, NOW)).toBe("On no desk. Its jobs run by themselves.");
  });
  test("a paused job says so before what it is", () => {
    expect(jobNote({ note: "Every Monday at 10:00", off: null, enabled: false })).toBe("Paused · Every Monday at 10:00");
    expect(jobNote({ note: "Every Monday at 10:00", off: null, enabled: true })).toBe("Every Monday at 10:00");
    expect(jobNote({ note: "x", off: "Can't do this job" })).toBe("Can't do this job");
  });
  test("what it runs on", () => {
    expect(runsOnText({ aiName: "Codex", model: null, modelLabel: null, effort: null })).toBe("Codex default");
    expect(runsOnText({ aiName: "Claude", model: "opus", modelLabel: "Opus 5.5", effort: "high" })).toBe("Opus 5.5, high effort");
  });
});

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
  test("one needs you, two need you", () => {
    const needs = (needsYou: number) => whereWords(mate("a", { counts: { desks: 2, visiting: 0, meetings: 0, tasks: 0, needsYou } }), clock, NOW).needs;
    expect([0, 1, 2].map(needs)).toEqual([undefined, "1 needs you", "2 need you"]);
  });
});

describe("a teammate's page", () => {
  test("places say what they are doing", () => {
    expect(placeNote(place({ since: "2026-12-17T09:48:00Z" }), clock, NOW)).toBe("Working, 12 min");
    expect(placeNote(place({ state: "need" }), clock, NOW)).toBe("Needs you");
    expect(placeNote(place({ state: "done", note: "Ready for review" }), clock, NOW)).toBe("Ready for review");
    expect(placeState(place({ state: "pick" }))).toBe("choose");
  });
  test("a desk's step is the one it is on, as the board card says, with the steps before it done", () => {
    // The server counts from 1: "Step 1 of 2" on the card.
    expect([1, 2].map((step) => stepText(place({ step, steps: 2 })))).toEqual(["1 of 2", "2 of 2"]);
    expect([1, 2].map((step) => stepsDone(place({ step, steps: 2 })))).toEqual([0, 1]);
    expect(stepsDone(place({ state: "done", step: 3, steps: 3 }))).toBe(3);
    expect(stepText(place({}))).toBeNull();
  });
  test("a meeting's step is how many are done, as its line says", () => {
    const m = place({ kind: "meeting", state: "working", step: 1, steps: 3 });
    expect(placeNote(m, clock, NOW)).toBe("1 of 3 done");
    expect(stepText(m)).toBe("1 of 3");
    expect(stepsDone(m)).toBe(1);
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
    expect(deskStepText({ status: "review", state: "need", running: false })).toBe("Needs you");
    expect(deskStepText({ status: "in_progress", running: true })).toBe("Working now");
    expect(deskStepText({ status: "in_progress", running: false, step: 2, steps: 5 })).toBe("From step 2 of 5");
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

test("words: the handle hint", () => {
  expect(handleHint("scout", null)).toBe("Write @scout to call them");
});

test("a job for all boards isn't offered to somebody of one board, nor outside text to one who can't read it", () => {
  const one = { scope: "board", outsideJobs: { can: true, why: null } }, all = { ...one, scope: "global" };
  expect(jobOff(one, { kind: "alerts", scope: "global" })).toBe("Only on this board, and this job is for all boards");
  expect(jobOff(one, { kind: "small", scope: "global" })).toContain("Only on this board");
  expect([jobOff(one, { kind: "small", scope: "board" }), jobOff(one, { kind: "schedule", scope: "board" }), jobOff(all, { kind: "alerts", scope: "global" })]).toEqual([undefined, undefined, undefined]);
  const codex = { scope: "global", outsideJobs: { can: false, alerts: true, why: "Small jobs unavailable" } };
  expect(jobOff(codex, { kind: "alerts", scope: "global" })).toBeUndefined();
  expect(jobOff(codex, { kind: "small", scope: "global" })).toBe("Small jobs unavailable");
  expect(jobOff({ ...codex, scope: "board" }, { kind: "alerts", scope: "global" })).toContain("Only on this board");
  expect(jobOff({ scope: "global", outsideJobs: { can: false, why: "Codex can't." } }, { kind: "small", scope: "board" })).toBe("Codex can't.");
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

test("a stopped ticket says Stopped on the page and in Who takes over", () => {
  expect(placeNote(place({ state: "done", note: "Stopped" }), clock, NOW)).toBe("Stopped");
  expect(deskStepText({ status: "review", state: "done", outcome: "stopped" })).toBe("Stopped");
  expect(deskStepText({ status: "review", state: "need", outcome: "stopped" })).toBe("Needs you");
});

test("Who takes over keeps the reason even on a numbered step", () => {
  const i = { board: "shop", boardName: "Shop", state: "need", step: 2, steps: 3 };
  expect(handoverNote({ ...i, attention: { kind: "blocked", label: "Blocked", since: "" } }, [i], true)).toBe("Blocked, step 2 of 3");
  expect(deskStepText({ state: "need", kind: "task", outcome: "failed" })).toBe("Failed");
  expect(deskStepText({ state: "back" })).toBe("Huddle");
  expect(deskStepText({ state: "pick" })).toBe("Resting. Pick who carries on");
});

test("a hand-over distinguishes the current plan from an ordinary reply", () => {
  const desk = { state: "need", attention: { kind: "reply", label: "New reply", since: "" } } as const;
  expect(deskStepText({ ...desk, planReady: true })).toBe("Plan ready");
  expect(deskStepText(desk)).toBe("Your turn");
});
