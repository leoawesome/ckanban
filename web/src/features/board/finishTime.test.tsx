import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { cardDesk } from "../ticket/deskView";
import { CardFoot } from "./CardFoot";
import { timeBar, timeText, type FinishTime } from "./finishTime";

const MIN = 60_000;
/** 14:02 on a clock in the test's own time zone, and minutes from there. */
const T0 = new Date(2026, 11, 23, 14, 2).getTime();
const at = (min: number) => new Date(T0 + min * MIN).toISOString();
/** Started 14:02, usually done by 14:20, late from 14:25, then 14:45. */
const run: FinishTime = { from: at(0), by: at(18), late: at(23), guess: at(43) };
const own = { status: "in_progress", running: true, finishTime: { kind: "card", ...run } };
const feature = (...finish: FinishTime[]) => ({ status: "in_progress", main: true, familyCard: { finish, line: { tone: "work" } } });
const see = (t: Parameters<typeof timeBar>[0], min: number) => {
  const b = timeBar(t, T0 + min * MIN);
  return b && [timeText(b), Math.round(b.share * 100), b.late];
};

test("each state has its words, its length and its look", () => {
  expect(see(own, 0)).toEqual(["usually done by 14:20", 0, false]);
  expect(see(own, 6)).toEqual(["usually done by 14:20", 33, false]);
  expect(see(own, 18)).toEqual(["usually done by 14:20", 100, false]);
  // Past the time shown, not late yet: no time.
  expect(see(own, 19)).toEqual(["a little longer than usual", 100, false]);
  expect(see(own, 24)).toEqual(["longer than usual, now about 14:45", 100, true]);
  expect(see(own, 44)).toEqual(["much longer than usual", 100, true]);
  expect(timeBar(own, T0)!.from).toBe("14:02");
});

test("a feature shows its running task, and of several the one done last", () => {
  expect(see(feature(run), 6)).toEqual(["this task usually done by 14:20", 33, false]);
  expect(see(feature(run), 19)![0]).toBe("this task takes a little longer than usual");
  expect(see(feature(run), 24)![0]).toBe("this task takes longer than usual, now about 14:45");
  const second = { from: at(10), by: at(53), late: at(70), guess: at(98) };
  expect(see(feature(run, second), 12)![0]).toBe("these tasks usually done by 14:55");
  // One runs late, but the other ends later still.
  expect(see(feature(run, second), 30)![0]).toBe("these tasks usually done by 14:55");
  expect(see(feature(second, run), 50)).toEqual(["these tasks take much longer than usual", 100, true]);
});

test("a feature with several tasks shows when all of them are done", () => {
  const whole = (all: FinishTime, ...finish: FinishTime[]) => ({ status: "review", main: true, familyCard: { finish, finishAll: all, line: { tone: "work" } } });
  const all: FinishTime = { from: at(0), by: at(58), late: at(80), guess: at(148) };
  expect(see(whole(all, run), 29)).toEqual(["all tasks usually done by 15:00", 50, false]);
  // Also between two tasks, and when the running one has no time of its own.
  expect(see(whole(all), 29)![0]).toBe("all tasks usually done by 15:00");
  expect(see(whole(all, run), 60)![0]).toBe("a little longer than usual");
  expect(see(whole(all, run), 81)).toEqual(["longer than usual, now about 16:30", 100, true]);
  expect(see(whole(all, run), 150)![0]).toBe("much longer than usual");
  // Never before a task that runs now is done.
  const long = { from: at(50), by: at(73), late: at(90), guess: at(120) };
  expect(see(whole(all, long), 55)![0]).toBe("all tasks usually done by 15:15");
  // A task that asks or fails wins.
  expect(see({ ...whole(all, run), familyCard: { finishAll: all, finish: [run], line: { tone: "fail" } } }, 29)).toBeNull();
});

test("a reply shows its time only once it has gone on for a while", () => {
  const reply = { ...run, after: at(5) };
  expect(see({ ...own, status: "review", finishTime: { kind: "reply", ...reply } }, 4)).toBeNull();
  expect(see({ ...own, status: "review", finishTime: { kind: "reply", ...reply } }, 6)).toEqual(["usually done by 14:20", 33, false]);
  expect(see(feature(run, reply), 4)).toBeNull();
  expect(see(feature(run, reply), 6)![0]).toBe("these tasks usually done by 14:20");
});

test("no guess, no time bar", () => {
  expect(see({ status: "in_progress", running: true }, 6)).toBeNull();
  // Too few past runs: the server keeps only the start.
  expect(see({ ...own, finishTime: { from: at(0) } }, 6)).toBeNull();
  expect(see({ ...own, finishTime: null }, 6)).toBeNull();
  // A running task without a time (the server then sends none), and a feature with only its own old field.
  expect(see({ status: "in_progress", main: true, familyCard: { finish: undefined, line: { tone: "work" } } }, 6)).toBeNull();
  expect(see({ ...own, main: true }, 6)).toBeNull();
  // Not at work.
  expect(see({ ...own, status: "review", running: false }, 6)).toBeNull();
});

test("what needs the user, and a quiet run, win over the finish time", () => {
  expect(timeBar(own, T0 + 6 * MIN, true)).toBeNull();
  expect(see({ ...own, stalled: { minutes: 10 } }, 6)).toBeNull();
  expect(see({ ...own, signInPause: {} }, 6)).toBeNull();
  expect(see({ ...feature(run), familyCard: { finish: [run], line: { tone: "warn" } } }, 6)).toBeNull();
});

test("the card shows the time bar in place of the step bar, and the step bar when there is no guess", () => {
  const desk = { ...cardDesk({ status: "in_progress", desk: { state: "working", who: "reviewer" } }, "codex", { now: 0 }), note: "Step 3 of 4", edge: { steps: 4, done: 2, kind: "working" as const } };
  const card = (min: number, t: Parameters<typeof timeBar>[0]) =>
    renderToStaticMarkup(createElement(CardFoot, { ai: "codex", id: "one-turn", desk, bar: timeBar(t, T0 + min * MIN) }));
  const ok = card(9, own);
  expect(ok).toContain("Step 3 of 4");
  expect(ok).toContain('class="card-progress time-bar"');
  expect(ok).toContain('value="0.5" max="1"');
  // Screen readers hear the same words as on screen.
  expect(ok).toContain('aria-valuetext="usually done by 14:20"');
  expect(ok).toContain('id="one-turn-time" title="usually done by 14:20, started 14:02">done by <b>14:20</b>');
  expect(ok).not.toContain("Completed steps");
  expect(card(24, own)).toContain('class="card-progress time-bar late"');
  const none = card(9, { ...own, finishTime: null });
  expect(none).toContain('<progress class="card-progress" value="2" max="4" aria-label="Completed steps">');
  expect(none).not.toContain("time-");
});
