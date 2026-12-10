import { describe, expect, test } from "bun:test";
import { quietChipText, stepsChipText, stepsToShow, unseenSteps, type RunStepsEntry } from "./runSteps";

const entry = (run: number, risky: number): RunStepsEntry => ({
  run, at: "", riskyCount: risky,
  risky: Array.from({ length: risky }, (_, i) => ({ kind: "push" as const, label: "Pushed", command: `git push ${run}-${i}` })),
  changed: [], changedCount: 0, read: [], readCount: 0, tried: [], triedCount: 0,
});

describe("run steps", () => {
  test("chip texts", () => {
    expect(stepsChipText(1)).toBe("1 step to check");
    expect(stepsChipText(3)).toBe("3 steps to check");
    expect(quietChipText({ run: 1, at: "", risky: 0, changed: 2, read: 5, tried: 0, unseen: 0 })).toBe("Last run: 2 files changed");
    expect(quietChipText({ run: 1, at: "", risky: 0, changed: 0, read: 1, tried: 0, unseen: 0 })).toBe("Last run: 1 file read");
    expect(unseenSteps({})).toBe(0);
  });

  test("unseen steps over several runs, newest first", () => {
    const runs = [entry(3, 1), entry(2, 0), entry(1, 2), entry(0, 4)];
    expect(stepsToShow(runs, 3).map((g) => g.run)).toEqual([3, 1]);
    expect(stepsToShow(runs, 0).map((g) => g.run)).toEqual([3]);
    expect(stepsToShow([entry(5, 0)], 0)).toEqual([]);
  });
});
