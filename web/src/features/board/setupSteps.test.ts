import { describe, expect, test } from "bun:test";
import { boardIsNew, setupProgress, setupSteps, type SetupFacts } from "./setupSteps";

const facts: SetupFacts = { teammate: true, folder: true, ranTicket: false, phoneAlerts: false, phoneOpened: false };

describe("setup checklist", () => {
  test("only boards made since the checklist came get it", () => {
    expect(boardIsNew("2026-12-11T09:00:00.000Z")).toBe(true);
    expect(boardIsNew("2026-11-01T09:00:00.000Z")).toBe(false);
    expect(boardIsNew(undefined)).toBe(false);
    expect(boardIsNew("not a date")).toBe(false);
  });
  test("waits until every fact is known", () => {
    expect(setupSteps({ ...facts, teammate: null })).toBeNull();
    expect(setupSteps({ ...facts, phoneAlerts: null })).toBeNull();
    expect(setupSteps({ ...facts, phoneOpened: null })).toBeNull();
  });
  test("ticks each step from its fact, in order", () => {
    const steps = setupSteps(facts)!;
    expect(steps.map((s) => s.id)).toEqual(["teammate", "folder", "ticket", "alerts", "phone"]);
    expect(steps.map((s) => s.done)).toEqual([true, true, false, false, false]);
    expect(setupProgress(steps)).toEqual({ done: 2, total: 5, complete: false });
  });
  test("complete once every step is done", () => {
    const steps = setupSteps({ teammate: true, folder: true, ranTicket: true, phoneAlerts: true, phoneOpened: true })!;
    expect(setupProgress(steps).complete).toBe(true);
  });
});
