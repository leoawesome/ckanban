import { describe, expect, test } from "bun:test";
import type { BoardTeammate, BoardTeammates } from "../../lib/api/types/teammates";
import { TASK_ROWS, type ProviderId, type TaskModels } from "../../lib/models";
import { TICKET_KINDS } from "../family/family";
import { COPY, loneAis, rowPick, rowWho, setPick, setWho, usualMate, usualPick } from "./taskWho";

const mate = (name: string, ai: ProviderId, aiOf: ProviderId | null, model: string | null = null, effort: string | null = null): BoardTeammate => ({
  name, label: name, does: null, runsOn: { ai, aiName: ai, model, effort, modelLabel: null }, aiOf, isDefault: false, canWork: true, restsTill: null, why: null,
});
const claude = mate("claude", "claude", "claude", "fable", "low"), codex = mate("codex", "codex", "codex", "gpt-1", "high");
const hoot = mate("hoot", "codex", null, "gpt-2"), qa = mate("qa", "claude", null, "fable", "max");
const list: BoardTeammates = { default: "claude", teammates: [claude, codex, hoot, qa] };

test("one row per kind of task", () => {
  expect(TASK_ROWS.slice(0, 3).map(r => r.label)).toEqual(["Research", "Design", "Build"]);
  expect(TASK_ROWS.map((r) => r.kind).sort()).toEqual([...TICKET_KINDS].sort());
});

describe("who a saved row means", () => {
  const who = (row: TaskModels["build"], l: BoardTeammates | null = list) => { const { mate: m, ...w } = rowWho(row, l); return { ...w, mate: m?.name ?? null }; };
  test("nothing, or only a model: a copy", () => {
    expect(who(undefined)).toEqual({ value: COPY, ai: null, mate: null, gone: null });
    expect(who({ model: "opus", effort: "high" }).value).toBe(COPY);
    expect(who({ provider: "", model: "opus", effort: "high" }).value).toBe(COPY);
  });
  test("an older row with only an AI: that AI's own teammate, or the AI alone", () => {
    expect(who({ provider: "codex", model: "", effort: "" })).toEqual({ value: "codex", ai: "codex", mate: "codex", gone: null });
    expect(who({ provider: "grok", model: "", effort: "" })).toEqual({ value: "ai:grok", ai: "grok", mate: null, gone: null });
  });
  test("a teammate: on the AI it has now; deleted: said so, but not while the list loads", () => {
    expect(who({ provider: "claude", teammate: "hoot", model: "opus", effort: "" })).toMatchObject({ value: "hoot", ai: "codex", mate: "hoot" });
    const row = { provider: "codex" as const, teammate: "ghost", model: "", effort: "" };
    expect(who(row)).toEqual({ value: "ghost", ai: "codex", mate: null, gone: "ghost" });
    expect(who(row, null).gone).toBeNull();
  });
  test("the AIs alone are only offered where no teammate stands for them", () => {
    expect(loneAis(["claude", "codex", "grok"], rowWho(undefined, list), list)).toEqual([{ value: "ai:grok", ai: "grok" }]);
    expect(loneAis(["claude"], rowWho(undefined, null), null)).toEqual([{ value: "ai:claude", ai: "claude" }]);
  });
});

describe("what a change saves", () => {
  const leo: TaskModels = { review: { model: "opus", effort: "high" } };
  test("other rows stay as they were, and the same choice changes nothing", () => {
    const next = setWho(leo, "fix", "hoot", list);
    expect(next.review).toBe(leo.review);
    expect(next.fix).toEqual({ provider: "codex", teammate: "hoot", model: "", effort: "" });
    expect(setWho(leo, "review", COPY, list)).toBe(leo);
  });
  test("a model stays with a teammate on the same AI and goes with one on another", () => {
    expect(setWho(leo, "review", "qa", list).review).toEqual({ provider: "claude", teammate: "qa", model: "opus", effort: "high" });
    expect(setWho(leo, "review", "hoot", list).review).toEqual({ provider: "codex", teammate: "hoot", model: "", effort: "" });
    expect(setWho(setWho(leo, "review", "qa", list), "review", COPY, list)).toEqual(leo);
  });
  test("back to a copy with nothing picked drops the row", () => {
    expect(setWho(setWho({}, "build", "hoot", list), "build", COPY, list)).toEqual({});
    expect(setPick({ build: { model: "opus", effort: "" } }, "build", { model: "" }, list)).toEqual({});
  });
  test("an AI without a teammate, and a model on a copy", () => {
    expect(setWho({}, "test", "ai:grok", list)).toEqual({ test: { provider: "grok", model: "", effort: "" } });
    expect(setPick({}, "test", { effort: "low" }, list)).toEqual({ test: { model: "", effort: "low" } });
  });
  test("a model saved while the teammate ran on another AI no longer counts", () => {
    const row = { provider: "claude" as const, teammate: "hoot", model: "opus", effort: "max" };
    expect(rowPick(row, rowWho(row, list))).toEqual({ model: "", effort: "" });
    expect(setPick({ fix: row }, "fix", { model: "gpt-9" }, list).fix).toEqual({ provider: "codex", teammate: "hoot", model: "gpt-9", effort: "" });
  });
});

// The same cases as the server's unit tests (tickets/task_who.rs).
describe("what an open row runs on", () => {
  test("Claude's own teammate only where it is lighter", () => {
    expect(usualPick("build", "claude", claude, null)).toEqual({ model: "opus", effort: "low" });
    expect(usualPick("review", "claude", claude, null)).toEqual({ model: "fable", effort: "high" });
    expect(usualPick("test", "claude", null, null)).toEqual({ model: "opus", effort: "medium" });
  });
  test("a teammate of your own builds on its model and looks things up on the usual one", () => {
    expect(usualPick("design", "claude", qa, null)).toEqual({ model: "fable", effort: "max" });
    expect(usualPick("build", "claude", qa, null)).toEqual({ model: "fable", effort: "max" });
    expect(usualPick("explore", "claude", qa, null)).toEqual({ model: "sonnet", effort: "medium" });
    expect(usualPick("fix", "codex", hoot, { model: "gpt-0", effort: "low" })).toEqual({ model: "gpt-2", effort: "low" });
    expect(usualPick("group", "codex", hoot, { model: "gpt-0", effort: "" })).toEqual({ model: "gpt-0", effort: null });
  });
  test("another AI's own teammate: the board's settings for it first", () => {
    expect(usualPick("build", "codex", codex, { model: "gpt-0", effort: "" })).toEqual({ model: "gpt-0", effort: "high" });
  });
  test("a copy is usually who new tickets start with", () => {
    expect(usualMate({ ...list, default: "qa" }, "claude")).toBe(qa);
    expect(usualMate(list, "codex")).toBe(codex);
    expect(usualMate(null, "claude")).toBeNull();
  });
});
