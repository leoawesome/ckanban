import { expect, test } from "bun:test";
import { runEnding, runTime } from "./runEnding";

const cases = [
  ["review", "done", false, "Ready for review"], ["done", "done", false, "Done"], ["done", null, false, "Done"],
  ["review", "blocked", false, "Blocked"], ["done", "blocked", false, "Blocked, now Done"],
  ["review", "failed", false, "Failed"], ["done", "failed", false, "Failed, now Done"],
  ["review", "stopped", false, "Stopped"], ["done", "stopped", false, "Stopped, now Done"],
  ["review", "needs_input", false, "Needs you"], ["planning", "needs_input", false, "Needs you"],
  ["done", "needs_input", false, "Needed you, now Done"],
  ["in_progress", null, true, "Working"], ["done", "blocked", true, "Working"],
  ["in_progress", null, false, "Waiting"], ["in_progress", "limit", false, "Waiting"],
  ["backlog", null, false, "Not started"], ["review", null, false, "Review"],
] as const;
for (const [status, outcome, running, text] of cases) {
  test(`${status}, ${outcome}${running ? ", running" : ""}: ${text}`, () => {
    expect(runEnding({ status, outcome, running }).text).toBe(text);
  });
}

test("the time names the year only when it isn't this one", () => {
  const at = new Date(2026, 11, 24, 9, 30).toISOString();
  expect(runTime(at, new Date(2026, 11, 25))).not.toContain("2026");
  expect(runTime(at, new Date(2027, 0, 2))).toContain("2026");
});
