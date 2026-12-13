// The run plan's progress line and list (web/src/features/board/runPlan.ts).
import { expect, test } from "bun:test";
import { planAge, planLive, planRows, progressLine } from "./runPlan";

const plan = (states: string[], extra: { runStartedAt?: string | null; at?: string } = {}) => ({
  items: states.map((state, i) => ({ text: `step ${i + 1}`, state })),
  at: extra.at ?? "2026-12-13T10:05:00.000Z",
  runStartedAt: extra.runStartedAt === undefined ? "2026-12-13T10:00:00.000Z" : extra.runStartedAt,
});

test("no plan, or only dropped steps: no line", () => {
  expect(progressLine(null, true)).toBeNull();
  expect(progressLine(undefined, false)).toBeNull();
  expect(progressLine(plan([]), true)).toBeNull();
  expect(progressLine(plan(["dropped"]), true)).toBeNull();
});

test("counts done out of steps not dropped, and names the doing step", () => {
  const l = progressLine(plan(["done", "done", "done", "doing", "todo", "todo", "dropped"]), true)!;
  expect(l.count).toBe("3 of 6");
  expect(l.pct).toBe(50);
  expect(l.text).toBe("step 4");
  expect(l.left).toBe(0);
});

test("without a doing step, the first to-do is the current one; all done says so", () => {
  expect(progressLine(plan(["done", "dropped", "todo", "todo"]), true)!.text).toBe("step 3");
  const all = progressLine(plan(["done", "done", "dropped"]), true)!;
  expect(all.count).toBe("2 of 2");
  expect(all.text).toBe("All done");
});

test("after the run: unticked steps are left open, nothing extra when all are done", () => {
  const l = progressLine(plan(["done", "done", "doing", "todo", "todo", "dropped"]), false)!;
  expect(l.count).toBe("2 of 5");
  expect(l.text).toBe("3 left open");
  expect(l.left).toBe(3);
  expect(progressLine(plan(["done", "done"]), false)!.text).toBe("");
});

test("a plan is live only while its own run works", () => {
  const p = plan(["doing"]);
  expect(planLive({ runStartedAt: "2026-12-13T10:00:00.000Z" }, p, true)).toBe(true);
  expect(planLive({ runStartedAt: "2026-12-13T10:00:00.000Z" }, p, false)).toBe(false);
  // A new run started and hasn't written its own plan yet: the old one shows as ended.
  expect(planLive({ runStartedAt: "2026-12-13T11:00:00.000Z" }, p, true)).toBe(false);
  // No run start on the plan: its last change decides.
  expect(planLive({ runStartedAt: "2026-12-13T10:01:00.000Z" }, plan(["doing"], { runStartedAt: null }), true)).toBe(true);
});

test("list rows: done, current, added, dropped, and left open after the run", () => {
  const p = { items: [{ text: "a", state: "done" }, { text: "b", state: "doing" }, { text: "c", state: "todo", added: true }, { text: "d", state: "dropped" }], at: "2026-12-13T10:05:00.000Z" };
  expect(planRows(p, true).map((r) => r.kind)).toEqual(["done", "doing", "todo", "dropped"]);
  expect(planRows(p, true)[2].added).toBe(true);
  expect(planRows(p, false).map((r) => r.kind)).toEqual(["done", "open", "open", "dropped"]);
});

test("updated time in plain words", () => {
  const now = Date.parse("2026-12-13T10:05:30.000Z");
  expect(planAge("2026-12-13T10:05:00.000Z", now)).toBe("updated just now");
  expect(planAge("2026-12-13T10:03:00.000Z", now)).toBe("updated 2 min ago");
  expect(planAge("2026-12-13T07:00:00.000Z", now)).toBe("updated 3 h ago");
  expect(planAge("2026-12-11T07:00:00.000Z", now)).toBe("updated 2 d ago");
});
