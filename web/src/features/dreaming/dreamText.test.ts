import { expect, test } from "bun:test";
import type { DreamDay, DreamNight } from "../../lib/api";
import { changeAbout, changeWords, dayLine, dayNote, dayText, noticedText, startedText, ticketLine, usedText } from "./dreamText";

const night = (over: Partial<DreamNight> = {}): DreamNight => ({ at: "2026-12-25T21:40:00.000Z", endedAt: "2026-12-25T21:49:00.000Z", state: "done", error: null, messages: 131, boardsRead: 3, weekPercent: 1, costUsd: 0.4, ...over });
const change = { id: "d_1", kind: "file", action: "edited", target: "AGENTS.md", title: "T", before: "a", after: "b", why: "", sources: [], undo: true, undoneAt: null, stuck: null } as const;
const board = { slug: "kanban", name: "kanban", shared: false, changes: [{ ...change, sources: [] }], tickets: [], noticed: [], turnedDown: [] };
const day = (over: Partial<DreamDay> = {}): DreamDay => ({ date: "2026-12-26", older: null, newer: null, state: "done", nights: [night()], boards: [board], quietBoards: 0, ...over });

test("a date is that day whatever the time zone, with its year only when it is another one", () => {
  expect(dayText("2026-12-26", new Date(2026, 11, 27))).toBe("Sat 26 Dec");
  expect(dayText("2026-12-26", new Date(2027, 0, 2))).toBe("Sat 26 Dec 2026");
});

test("the line under the date, for each way a night can end", () => {
  expect(dayLine(day())).toBe("1 change. Read 131 messages on 3 boards, took 9 minutes, used 1% of the week.");
  expect(dayLine(day({ state: "nothing", boards: [], nights: [night({ state: "nothing", messages: 1, boardsRead: 1, weekPercent: null })] })))
    .toBe("Nothing to change. Read 1 message on 1 board, took 9 minutes.");
  expect(dayLine(day({ state: "idle", boards: [] }))).toBe("Nothing new. No AI was started.");
  const failed = (code: "limit" | "no_ai" | "stopped", text: string) => day({ state: "failed", boards: [], nights: [night({ state: "failed", error: { code, text } })] });
  expect(dayLine(failed("stopped", "The board stopped while the night was running."))).toBe("The board stopped before Dreaming was done.");
  expect(dayLine(failed("limit", "Claude was at its limit"))).toBe("Stopped halfway. Claude was at its limit.");
  expect(dayLine(failed("no_ai", "Nobody is signed in."))).toBe("Couldn’t start. Nobody is signed in.");
  expect(dayLine(day({ state: "running", nights: [night({ state: "running", endedAt: null })] }))).toStartWith("A night is running now, since ");
});

test("two nights on one date are added up, without counting their boards twice", () => {
  expect(dayLine(day({ nights: [night(), night({ messages: 9, weekPercent: 0.5 })] }))).toBe("1 change. Read 140 messages in 2 nights, took 18 minutes, used 1.5% of the week.");
});

test("a stopped night says nothing was changed only when that is so", () => {
  expect(dayNote(day({ state: "failed", boards: [] }), null)).toBe("Nothing was changed. The next night reads these messages again.");
  expect(dayNote(day({ state: "failed" }), null)).toBe("What was done before that is below. The next night reads these messages again.");
  expect(dayNote(day(), null)).toBeNull();
  expect(dayNote(day({ state: "running" }), { at: "", step: "reviewing" })).toStartWith("Two reviewers are checking the changes.");
});

test("a day without results has no box: the line under the date says it already", () => {
  expect(dayNote(day({ state: "idle", boards: [] }), null)).toBeNull();
  expect(dayNote(day({ state: "nothing", boards: [] }), null)).toBeNull();
});

test("what a change is about", () => {
  expect(changeAbout({ kind: "rule", action: "added", target: null })).toBe("Memory, new rule");
  expect(changeAbout({ kind: "fact", action: "edited", target: null })).toBe("Memory, fact corrected");
  expect(changeAbout({ kind: "file", action: "edited", target: "AGENTS.md" })).toBe("AGENTS.md");
  expect(changeAbout({ kind: "teammate", action: "edited", target: "@qa-lead" })).toBe("Teammate @qa-lead");
  expect(changeAbout({ kind: "snippet", action: "added", target: "Reply" })).toBe("New snippet “Reply”");
  expect(changeAbout({ kind: "alert", action: "removed", target: null })).toBe("Alert rule, taken out");
});

test("the old and new words, unless the title already is the text", () => {
  expect(changeWords({ title: "T", before: "a", after: "b" })?.name).toBe("Before and after");
  expect(changeWords({ title: "Check first.", before: null, after: "Check first" })).toBeNull();
  expect(changeWords({ title: "New steps", before: null, after: "1. Look" })?.name).toBe("The new text");
  expect(changeWords({ title: "Paused", before: "every day", after: null })?.name).toBe("What it said before");
});

test("noticed, a ticket's column now, and what the nights used", () => {
  expect(noticedText({ text: "You ask", times: 4, days: 3 })).toBe("You ask (4 times, 3 days)");
  expect(noticedText({ text: "You ask", times: 1, days: 1 })).toBe("You ask (once)");
  const t = { slug: "k", ticketId: "t", title: "T", why: "You ask for it" };
  expect(ticketLine({ ...t, status: "ready" })).toBe("Queued. You ask for it.");
  expect(ticketLine({ ...t, status: null })).toBe("Deleted since. You ask for it.");
  const used = { days: 7, nights: 6, ai: "Claude", weekPercent: 4, costUsd: 2.1 };
  expect(usedText(used)).toBe("4% of your weekly Claude plan");
  expect(usedText({ ...used, weekPercent: 0.04 })).toBe("less than 0.1% of your weekly Claude plan");
  expect(usedText({ ...used, ai: "Grok", weekPercent: null })).toBe("6 nights on Grok, about $2.10 at list price. Its share of a plan isn’t known.");
  expect(usedText({ ...used, ai: "Grok", weekPercent: null, costUsd: null })).toBe("6 nights on Grok. Its share of a plan isn’t known.");
  expect(usedText({ ...used, nights: 2, ai: null })).toBe("Nothing: no night used an AI");
});

test("suggestions have words of their own, also on a night without normal work", () => {
  const s = (over = {}) => ({ boards: 1, offered: 2, error: null, ai: "Claude", weekPercent: 0.3, costUsd: 0.6, ...over });
  expect(dayLine(day({ nights: [night({ suggestions: s() })] }))).toEndWith("of the week. Suggested 2 ideas (0.3% of the week).");
  const idle = (over = {}) => day({ state: "idle", boards: [], nights: [night({ state: "idle", messages: 0, suggestions: s(over) })] });
  expect(dayLine(idle({ offered: 0, weekPercent: null }))).toBe("No new idea was worth suggesting.");
  expect(dayLine(idle({ offered: 0, error: { code: "failed", text: "x" } }))).toStartWith("Couldn’t check the ideas for suggestions; the next night tries again");
  expect(dayLine(idle({ ai: null, offered: 0 }))).toBe("Nothing new. No AI was started.");
  const now = new Date(2027, 0, 5);
  expect(startedText({ started: 5, offered: 14, since: new Date(2026, 11, 24).toISOString() }, now)).toBe("5 of 14 started since 24 Dec 2026");
});
