import { describe, expect, test } from "bun:test";
import type { DeskOption, DeskOptions } from "../../lib/api/types/desk";
import { allRest, benchSeats, boxWords, cardDesk, deskView, losesLine, onlyOne, optionLine, stepAt, stripRepeats, type DeskSeen, type DeskTicket } from "./deskView";

// Local times, so the clock words are the same in every time zone.
const T = (h: number, m = 0) => new Date(2026, 11, 17, h, m).toISOString();
const now = Date.parse(T(14, 12));
const item = (text: string, state: string, endedAt?: string) => ({ text, state, endedAt });
const plan = { at: T(14, 0), runStartedAt: T(14, 0), items: [item("Read it", "done", T(14, 2)), item("Find the bug", "done", T(14, 6)), item("Fix the page number", "doing"), item("Test", "todo")] };
const opt = (who: string, x: Partial<DeskOption> = {}): DeskOption => ({
  who, kind: "ai", ai: "codex", aiName: "Codex", modelLabel: null, canWork: true, why: null, restsTill: null, knows: null, lastHere: null,
  visiting: false, desks: 0, free: true, sameAi: false, loses: [], ...x,
});
const opts = (options: DeskOption[], x: Partial<DeskOptions> = {}): DeskOptions => ({
  who: "claude", running: false, options, resting: [], likely: options.find((o) => o.canWork)?.who ?? null, uses: { chrome: false, connections: false }, ...x,
});
const desk = (x: Partial<DeskSeen> = {}): DeskSeen => ({ phone: false, now, ...x });
const view = (t: DeskTicket, x: Partial<DeskSeen> = {}) => deskView(t, "claude", desk(x));
const working: DeskTicket = { status: "in_progress", running: true, runPlan: plan, runStartedAt: T(14, 0), desk: { who: "claude", state: "working", step: 3, steps: 4, since: T(14, 7) } };
const rest = (x = {}): DeskTicket => ({ status: "review", runPlan: plan, desk: { who: "claude", state: "rest", restsTill: T(16), byItself: true, step: 3, steps: 4, ...x } });

describe("the strip", () => {
  test("working: the step, its words on a computer, how long", () => {
    expect(view(working)).toMatchObject({ who: "claude", state: "working", title: "@claude is working", sub: "Step 3 of 4, fix the page number. 5 min", act: "call", edge: { steps: 4, done: 2, kind: "working" } });
    expect(view(working, { phone: true }).sub).toBe("Step 3 of 4, 5 min");
  });
  test("working with no steps yet: never an empty progress bar", () => {
    const t: DeskTicket = { status: "in_progress", running: true, desk: { who: "claude", state: "working", since: T(14, 12) } };
    expect(view(t)).toMatchObject({ sub: "Reading the ticket", edge: { steps: 0 } });
    expect(view({ ...t, desk: { who: "claude", state: "working", since: T(13, 2) } }).sub).toBe("Working for 1 h 10 min");
  });
  test("resting by itself, with someone who can carry on", () => {
    expect(view(rest(), { options: opts([opt("codex")]) })).toMatchObject({ state: "resting", title: "@claude is resting", sub: "Carries on by itself at 16:00", act: "carry", edge: { done: 2, kind: "resting" } });
  });
  test("nothing is offered before the board said who can come", () => expect(view(rest()).act).toBeNull());
  test("only one teammate: add one", () => {
    const o = opts([opt("codex", { canWork: false, why: "Codex isn't signed in" })]);
    expect(onlyOne(o)).toBe(true);
    expect(view(rest(), { options: o }).act).toBe("add");
  });
  test("everyone resting: no button, and who is back first", () => {
    const o = opts([opt("codex", { canWork: false, restsTill: T(15, 30) })], { resting: [{ credit: "codex", name: "Codex", restsTill: T(15, 30), who: ["codex"] }, { credit: "claude", name: "Claude", restsTill: T(16), who: ["claude"] }] });
    expect(allRest(o)).toBe(true);
    expect(view(rest(), { options: o })).toMatchObject({ title: "Everyone is resting", sub: "@claude carries on by itself at 16:00. @codex is back first, at 15:30.", act: null });
    expect(view(rest(), { options: o, phone: true }).sub).toBe("@claude carries on at 16:00");
  });
  test("who carries on: the likely one in one tap, and what it can't do", () => {
    const t = { ...rest({ state: "pick", byItself: false }), limit: { resetAt: T(16), auto: false, capped: true } };
    const v = view(t, { options: opts([opt("codex", { loses: ["chrome"] })]) });
    expect(v).toMatchObject({ state: "choose", title: "Who carries on?", sub: "@claude rests till 16:00 and already came back 3 times today", act: "pick", edge: { kind: "needs" } });
    expect(v.likely?.who).toBe("codex");
    expect(v.warn).toBe("This ticket used your Chrome. @codex can't, so those steps wait for you or get skipped.");
    expect(view(t, { options: opts([opt("codex")]) }).warn).toBeNull();
  });
  test("a meeting, also while the one here rests", () => {
    const t: DeskTicket = { status: "review", runPlan: plan, desk: { who: "claude", state: "meeting", meeting: { id: "h", done: 3, total: 4 } } };
    const m = { meeting: { done: 3, total: 4 } };
    expect(view(t, m)).toMatchObject({ title: "@claude waits for the meeting", sub: "3 of 4 done", act: "look", edge: { kind: "waiting" } });
    expect(view(t, { ...m, phone: true }).title).toBe("@claude waits");
    expect(view(rest(), m)).toMatchObject({ title: "@claude is resting", sub: "Meeting: 3 of 4 done · Credit at 16:00", act: "look" });
    expect(view({ ...t, desk: { who: "claude", state: "idle" } }, { meeting: { done: 0, total: 6, waitUntil: T(16) } }).sub).toBe("The meeting starts at 16:00");
  });
  test("the meeting's answer is back", () => {
    const t: DeskTicket = { status: "review", desk: { who: "claude", state: "done" } };
    expect(view(t, { found: 2 })).toMatchObject({ state: "needs", title: "@claude needs your answer", sub: "The meeting found 2 things", act: "answer" });
    expect(view(t, { found: 1 }).sub).toBe("The meeting found 1 thing");
    expect(view(t, { found: 0 }).title).toBe("@claude finished");
  });
  test("needs you: the chat's own words win, a failure says so", () => {
    const t: DeskTicket = { status: "review", desk: { who: "qa", state: "need" }, attention: { kind: "questions", label: "Answer Claude" } };
    expect(view(t, { need: { detail: "2 questions for you" } })).toMatchObject({ title: "@qa needs your answer", sub: "2 questions for you", act: "answer" });
    expect(view(t).sub).toBe("It asked you something");
    expect(view({ ...t, attention: { kind: "failed", label: "Failed" }, error: "boom\nmore" })).toMatchObject({ title: "@qa got stuck", sub: "boom" });
  });
  test("a plain wait for your answer only repeats the header line; news, buttons and people keep the strip", () => {
    const t: DeskTicket = { status: "review", desk: { who: "qa", state: "need" }, attention: { kind: "questions", label: "Answer Claude" } };
    const none = { button: false, people: false };
    expect(stripRepeats(view(t), none)).toBe(true);
    expect(stripRepeats(view(t, { need: { detail: "2 questions for you" } }), none)).toBe(true);
    expect(stripRepeats(view({ ...t, attention: { kind: "reply", label: "Claude replied" } }), none)).toBe(true);
    expect(stripRepeats(view({ ...t, attention: { kind: "blocked", label: "Plan stuck" } }), none)).toBe(true);
    expect(stripRepeats(view(t), { button: true, people: false })).toBe(false);
    expect(stripRepeats(view(t), { button: false, people: true })).toBe(false);
    expect(stripRepeats(view({ ...t, attention: { kind: "failed", label: "Failed" }, error: "boom" }), none)).toBe(false);
    expect(stripRepeats(view({ status: "review", desk: { who: "claude", state: "done" } }, { found: 2 }), none)).toBe(false);
    expect(stripRepeats(view(working), none)).toBe(false);
  });
  test("a colleague's message waits: nobody says the teammate needs an answer, and the strip leaves the room to the message", () => {
    const t: DeskTicket = { status: "review", desk: { who: "qa", state: "need" }, attention: { kind: "share", label: "Maya waits" } };
    const v = view(t);
    expect(v).toMatchObject({ title: "Maya waits", sub: "A message for @qa" });
    expect(stripRepeats(v, { button: false, people: false })).toBe(true);
    expect(boxWords(v, t.desk, false, 0)).toBe("Message @qa, or @ someone");
    expect(cardDesk(t, "claude", { now: 0 })).toMatchObject({ word: "Maya waits", note: "" });
  });
  test("nobody here, finished, and just sitting", () => {
    expect(view({ status: "ready", desk: { who: null, state: "empty" } })).toMatchObject({ who: null, title: "Nobody sits here yet", act: "signin" });
    const done: DeskTicket = { status: "review", runStartedAt: T(13, 0), runEndedAt: T(13, 34), runPlan: { ...plan, runStartedAt: T(13), items: plan.items.map((i) => ({ ...i, state: "done" })) }, desk: { who: "codex", state: "done" } };
    expect(view(done)).toMatchObject({ title: "@codex finished", sub: "4 of 4 steps in 34 min", edge: { done: 4, steps: 4 } });
    expect(view({ status: "backlog" })).toMatchObject({ who: null, title: "Nobody sits here yet", act: "carry" });
  });
});

describe("the card", () => {
  const card = (t: DeskTicket, x = {}) => cardDesk(t, "claude", { now, ...x });
  test("one word each, and only amber asks for the user", () => {
    expect(card(working)).toMatchObject({ word: "Working", note: "Step 3 of 4", warn: false, edge: { steps: 4, done: 2 } });
    expect(card(rest())).toMatchObject({ word: "Resting", note: "till 16:00", warn: false, pick: false });
    expect(card(rest({ state: "pick" }))).toMatchObject({ word: "Who carries on?", warn: true, pick: true });
    expect(card({ status: "review", desk: { who: "qa", state: "need" } })).toMatchObject({ word: "Needs your answer", warn: true });
    expect(card({ status: "review", desk: { who: "qa", state: "done" } })).toMatchObject({ word: "Ready for you", state: "done", warn: false });
    expect(card({ status: "review", desk: { who: "qa", state: "meeting", meeting: { id: "h", done: 3, total: 4 } } })).toMatchObject({ word: "Waiting for review", note: "3 of 4 done" });
    expect(card({ status: "ready", desk: { who: null, state: "empty" } })).toMatchObject({ who: null, word: "Nobody sits here yet" });
    expect(card({ status: "backlog" })).toMatchObject({ who: null, word: "Nobody sits here yet", edge: null });
  });
  test("what exactly it needs, when that isn't a plain answer", () => {
    const need = (label: string) => card({ status: "review", desk: { who: "qa", state: "need" }, attention: { kind: "questions", label } }).note;
    expect([need("Answer Claude"), need("Add keys"), need("3 tasks need you")]).toEqual(["", "add keys", "3 tasks"]);
  });
  test("visitors never show, and a Done card keeps no edge", () => {
    expect(JSON.stringify(card({ ...working, desk: { ...working.desk!, visiting: ["codex"] } }))).not.toContain("codex");
    expect(card({ status: "done", runPlan: plan, desk: { who: "qa", state: "done" } }).edge).toBeNull();
  });
  test("a main ticket's tasks are its edge while it has no steps of its own", () => {
    expect(card({ status: "review", desk: { who: "claude", state: "idle" } }, { works: "2 tasks at work", tasks: { done: 3, total: 9 } })).toMatchObject({ state: "working", note: "2 tasks at work", edge: { steps: 9, done: 3 } });
  });
});

test("the message box says what happens to the message", () => {
  const words = (t: DeskTicket, phone = false, x: Partial<DeskSeen> = {}) => boxWords(view(t, x), t.desk, phone, now);
  expect(words(working)).toBe("Message @claude, or @ someone");
  // Beside a teammate's chat the box says which chat it answers, but never hides when the message is read.
  expect(boxWords(view(working), working.desk, false, now, true)).toBe("Reply in this ticket");
  expect(boxWords(view(rest()), rest().desk, false, now, true)).toBe("Message @claude, it reads this at 16:00");
  expect(words(rest())).toBe("Message @claude, it reads this at 16:00");
  expect(words(rest(), true)).toBe("@claude reads this at 16:00");
  expect(words(rest({ state: "pick" }), true)).toBe("Pick someone, or @ them");
  expect(words({ status: "ready", desk: { who: null, state: "empty" } })).toBe("Saved here until someone sits down");
});

test("who carries on: each row says how it knows the ticket, or why it can't", () => {
  const line = (x: Partial<DeskOption>) => optionLine(opt("codex", x), now, "claude");
  expect(line({ knows: "visited", lastHere: T(14, 7) })).toBe("Visited this desk at 14:07");
  expect(line({ knows: "started" })).toBe("Started this ticket");
  expect(line({ desks: 1 })).toBe("At 1 other desk");
  expect(line({})).toBe("Free");
  expect(line({ canWork: false, sameAi: true, restsTill: T(16) })).toBe("Same credit as @claude, back at 16:00");
  expect(line({ canWork: false, restsTill: T(15, 30) })).toBe("Rests till 15:30");
  expect(line({ canWork: false, why: "Codex isn't signed in." })).toBe("Codex isn't signed in");
  expect(losesLine(opt("codex"))).toBeNull();
});

test("the bench: everyone once, newest first, without whoever sits here", () => {
  const been = [
    { who: "codex", kind: "desk" as const, from: T(12), to: T(13) }, { who: "qa", kind: "visit" as const, from: T(14), to: T(14, 6) },
    { who: "codex", kind: "visit" as const, from: T(14, 8), to: null }, { who: "claude", kind: "desk" as const, from: T(13), to: null },
  ];
  expect(benchSeats({ who: "claude", state: "working", visiting: ["codex"], been }, now).map((b) => [b.who, b.note])).toEqual([["codex", "visiting now"], ["qa", "visited 14:06"]]);
});

test("a hand-over names the step it went on from", () => {
  expect(stepAt(plan, T(14, 12))).toBe(3);
  expect(stepAt(plan, T(13, 0))).toBeNull();
  expect(stepAt(null, T(14))).toBeNull();
});

test("waiting before the roster loads, concurrent work and higher priority answers", () => {
  const meeting = { id: "m", done: 1, total: 3 };
  const waiting = { status: "review", desk: { who: "qa", state: "meeting" as const, meeting } };
  expect(view(waiting)).toMatchObject({ state: "meeting", sub: "1 of 3 done", act: null });
  expect(view(working, { meeting })).toMatchObject({ state: "working", act: "look" });
  expect(view(waiting, { meeting, need: { detail: "Which?" } })).toMatchObject({ state: "needs", act: "answer" });
  expect(view({ ...waiting, desk: { who: "qa", state: "need" }, outcome: "failed" }, { found: 2 }).title).toBe("@qa got stuck");
  for (const restsTill of [null, "invalid"]) {
    expect(view(rest({ restsTill })).sub).toContain("when its credit is back");
    expect(cardDesk(rest({ restsTill }), "claude", { now }).note).toBe("");
  }
  expect(cardDesk(rest({ state: "pick" }), "claude", { now }).note).toBe("Credit at 16:00");
  expect(view(rest({ state: "meeting" }), { meeting }).sub).toContain("Credit at 16:00");
});

test("card only counts reviewers actually working", () => {
  const desk = { state: "meeting" as const, who: "qa", meeting: { id: "a", done: 2, total: 6 } };
  const card = (working: number) => cardDesk({ status: "review", desk, huddleLine: { working } }, "claude", { now });
  expect(card(2).note).toBe("2 reviewing · 2 of 6 done");
  expect(card(0).note).toBe("2 of 6 done");
});

test("the details sheet distinguishes a paused desk from a completed review", () => {
  const ticket: DeskTicket = { status: "review", outcome: "stopped", desk: { who: "claude", state: "done" } };
  expect(view(ticket)).toMatchObject({ state: "plain", title: "Paused" });
  expect(view({ ...ticket, outcome: "done" }).state).toBe("done");
});
