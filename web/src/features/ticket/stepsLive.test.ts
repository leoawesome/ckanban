import { describe, expect, test } from "bun:test";
import { workingInFamily } from "../family/family";
import { stepsLine, stepsLineText, stepsWorking, taskName, workingHead, workingLine, workingSum } from "./stepsLive";

const at = (n: number) => `2026-11-07T00:00:0${n}Z`;
const t = (id: string, extra: Record<string, unknown> = {}) => ({ id, title: `T ${id}`, status: "backlog", createdAt: at(0), running: false, ...extra });

describe("the chat's steps working line", () => {
  test("no line with nothing running", () => {
    expect(stepsLine([])).toBeNull();
    expect(stepsLineText([])).toBe("");
  });
  test("one step names it", () => {
    expect(stepsLineText(["Build the login page"])).toBe("Working: Build the login page");
  });
  test("several steps count and name them, then and N more", () => {
    expect(stepsLineText(["Build the login page", "Test the signup"])).toBe("2 tasks working: Build the login page, Test the signup");
    expect(stepsLineText(["A", "B", "C", "D"])).toBe("4 tasks working: A, B and 2 more");
    expect(stepsLine(["A", "B", "C"])!.more).toBe(1);
  });
});

describe("which tickets of a feature are working", () => {
  const main = t("m", { main: true, status: "review", running: true });
  const board = [
    main,
    t("a", { tool: true, partOf: "m", running: true, status: "in_progress", createdAt: at(1) }),
    t("b", { tool: true, partOf: "m", status: "done", createdAt: at(2) }),
    t("c", { partOf: "m", running: true, createdAt: at(3) }), // added by the user, not a tool ticket
    t("d", { tool: true, partOf: "m", status: "ready", createdAt: at(4) }),
    t("x", { running: true }), // another feature's ticket
  ];
  test("running and queued steps count, an added running ticket too, the main ticket and others never", () => {
    expect(stepsWorking(board, main).map((x) => x.id)).toEqual(["a", "c", "d"]);
  });
  test("only a main ticket's chat shows the line", () => {
    expect(stepsWorking(board, { id: "m" })).toEqual([]);
  });
  test("the main ticket alone running gives no line", () => {
    expect(stepsWorking([main, t("b", { tool: true, partOf: "m", status: "done" })], main)).toEqual([]);
  });
  test("the shared rule leaves the main ticket out even when it is listed", () => {
    expect(workingInFamily(board.slice(0, 5), "m", (x) => !!x.running).map((x) => x.id)).toEqual(["a", "c", "d"]);
  });
});

describe("the Progress box's task rows", () => {
  const plan = (states: string[], at = "2026-12-13T06:10:00Z", runStartedAt = "2026-12-13T06:00:00Z") =>
    ({ items: states.map((state, i) => ({ text: `S${i + 1}`, state })), at, runStartedAt });
  test("a running task's plan of this run gives its line: step on now and the bar", () => {
    const l = workingLine({ status: "in_progress", running: true, runStartedAt: "2026-12-13T06:00:00Z", runPlan: plan(["done", "doing", "todo"]) })!;
    expect(l.label).toBe("Step 2 of 3");
    expect(l.text).toBe("S2");
    expect(l.segs).toEqual(["done", "doing", "todo"]);
  });
  test("no plan, or one left by an earlier run, gives no line (the row shows its name only)", () => {
    expect(workingLine({ status: "in_progress", running: true, runStartedAt: "2026-12-13T06:00:00Z" })).toBeNull();
    expect(workingLine({ status: "in_progress", running: true, runStartedAt: "2026-12-13T07:00:00Z", runPlan: plan(["done"]) })).toBeNull();
    expect(workingLine({ status: "ready", running: false, runPlan: plan(["done", "todo"]) })).toBeNull();
  });
  test("the fold button counts tasks and the steps done in the plans shown", () => {
    const a = workingLine({ status: "in_progress", running: true, runPlan: plan(["done", "done", "doing", "todo", "todo", "todo", "todo"]) });
    const b = workingLine({ status: "in_progress", running: true, runPlan: plan(["done", "doing", "todo", "todo", "todo", "dropped", "todo"]) });
    const sum = workingSum([a, b, null]);
    expect(sum).toEqual({ tasks: 3, done: 3, total: 13 });
    expect(workingHead(sum, false)).toEqual({ count: "3 tasks", steps: "3 of 13 steps done" });
    expect(workingHead(sum, true)).toEqual({ count: "3", steps: "3 of 13" });
  });
  test("one task without a plan: no steps part", () => {
    expect(workingHead(workingSum([null]), false)).toEqual({ count: "1 task", steps: "" });
  });
  test("a row's name is its kind and title, the kind once", () => {
    expect(taskName({ title: "Rework the Plan line", kind: "build" })).toBe("Build: Rework the Plan line");
    expect(taskName({ title: "Build: Rework the Plan line", kind: "build" })).toBe("Build: Rework the Plan line");
    expect(taskName({ title: "Screenshots" })).toBe("Screenshots");
  });
});
