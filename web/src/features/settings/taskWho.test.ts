import { describe, expect, test } from "bun:test";
import type { BoardTeammate, BoardTeammates } from "../../lib/api/types/teammates";
import { TASK_ROWS, type ProviderId, type TaskModels } from "../../lib/models";
import { TICKET_KINDS } from "../family/family";
import { FOLLOW, followMate, meaningful, rowCounts, rowKey, rowStep, rowWho, setStep, setWho, stepEffort } from "./taskWho";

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
  test("nothing, or an old row with only a model: follow the ticket, at the teammate's effort", () => {
    expect(who(undefined)).toEqual({ value: FOLLOW, mate: null, gone: null });
    const old = { model: "fable", effort: "high" };
    expect(who(old).value).toBe(FOLLOW);
    expect(rowStep(old)).toBe(0);
    expect(who({ provider: "", model: "opus", effort: "high" }).value).toBe(FOLLOW);
  });
  test("an older row with only an AI: no implied teammate", () => {
    expect(who({ provider: "codex", model: "", effort: "" })).toEqual({ value: "ai:codex", mate: null, gone: null });
    expect(who({ provider: "grok", model: "", effort: "" }).value).toBe("ai:grok");
  });
  test("a teammate; deleted: said so, but not while the list loads", () => {
    expect(who({ provider: "claude", teammate: "hoot", model: "opus", effort: "" })).toMatchObject({ value: "hoot", mate: "hoot" });
    const row = { provider: "codex" as const, teammate: "ghost", model: "", effort: "" };
    expect(who(row)).toEqual({ value: "ghost", mate: null, gone: "ghost" });
    expect(who(row, null).gone).toBeNull();
  });
  test("a name an older version saved means the teammate the server says; without its word, as before", () => {
    const row = { teammate: "scout", model: "", effort: "" };
    const old = { name: "scout", label: "Scout", hidden: false };
    expect(who(row, { ...list, legacyOwners: [{ ...old, now: "qa" }] })).toEqual({ value: "qa", mate: "qa", gone: null });
    for (const l of [{ ...old, now: null }, old, { ...old, now: "left" }]) expect(who(row, { ...list, legacyOwners: [l] })).toEqual({ value: "scout", mate: null, gone: "scout" });
  });
  test("an effort step is -1 or 1; anything else is the teammate's", () => {
    expect(rowStep({ model: "", effort: "", effortStep: 1 })).toBe(1);
    expect(rowStep({ model: "", effort: "", effortStep: 7 as any })).toBe(0);
  });
});

test("an old row with only a model or effort says nothing, so the all-boards row shows through", () => {
  expect(rowCounts({ model: "opus", effort: "high" })).toBe(false);
  expect(rowCounts({ model: "", effort: "", copy: true })).toBe(true);
  expect(rowCounts({ model: "", effort: "", effortStep: -1 })).toBe(true);
  expect(rowCounts({ model: "", effort: "", teammate: "qa" })).toBe(true);
  expect(meaningful({ review: { model: "opus", effort: "high" }, build: { model: "", effort: "", provider: "codex" } })).toEqual({ build: { model: "", effort: "", provider: "codex" } });
});

describe("what a change saves", () => {
  test("choose who before changing effort on a provider-only row", () => {
    const tasks: TaskModels = { build: { provider: "codex", model: "", effort: "" } };
    expect(setStep(tasks, "build", 1, list)).toBe(tasks);
    expect(setWho(tasks, "build", FOLLOW, list)).toEqual({});
  });
  test("a teammate is saved with its AI; the step stays; an old model and effort go", () => {
    const tasks: TaskModels = { review: { model: "fable", effort: "high", effortStep: 1 } };
    expect(setWho(tasks, "review", "hoot", list).review).toEqual({ model: "", effort: "", teammate: "hoot", provider: "codex", effortStep: 1 });
    expect(setWho(tasks, "review", FOLLOW, list)).toBe(tasks);
  });
  test("follow the ticket at the teammate's effort removes the row", () => {
    const tasks = setWho({}, "build", "qa", list);
    expect(setWho(tasks, "build", FOLLOW, list)).toEqual({});
    expect(setStep({}, "build", 1, list)).toEqual({ build: { model: "", effort: "", effortStep: 1 } });
    expect(setStep(setStep({}, "build", 1, list), "build", 0, list)).toEqual({});
  });
  test("an older version's name: looking and picking the same teammate change nothing, a step there and back neither", () => {
    const l: BoardTeammates = { ...list, legacyOwners: [{ name: "scout", label: "Scout", hidden: false, now: "qa" }] };
    const tasks: TaskModels = { build: { teammate: "scout", provider: "claude", model: "", effort: "" } };
    expect(setWho(tasks, "build", "qa", l)).toBe(tasks);
    const up = setStep(tasks, "build", 1, l);
    expect(up.build).toMatchObject({ teammate: "scout", provider: "claude", effortStep: 1 });
    expect(rowKey(setStep(up, "build", 0, l).build)).toEqual(rowKey(tasks.build));
    expect(setWho(tasks, "build", "hoot", l).build).toMatchObject({ teammate: "hoot", provider: "codex" });
  });
  test("an old row and its cleaned copy compare equal", () => {
    expect(rowKey({ model: "fable", effort: "high" })).toEqual(rowKey({ model: "", effort: "" }));
    expect(rowKey({ model: "", effort: "", effortStep: -1 })).not.toEqual(rowKey({ model: "", effort: "" }));
  });
});

describe("the effort a row runs at", () => {
  const levels = ["low", "medium", "high", "xhigh", "max"];
  test("one step along the AI's levels, stopping at the ends", () => {
    expect(stepEffort(levels, "high", 1)).toBe("xhigh");
    expect(stepEffort(levels, "high", -1)).toBe("medium");
    expect(stepEffort(levels, "max", 1)).toBe("max");
    expect(stepEffort(levels, "low", -1)).toBe("low");
    expect(stepEffort(levels, "high", 0)).toBe("high");
  });
  test("a level the AI doesn't list steps from medium", () => {
    expect(stepEffort(["low", "medium", "high"], "ultra", 1)).toBe("high");
  });
});

test("follow the ticket means who new tickets start with, without guessing from the board AI", () => {
  expect(followMate({ ...list, default: "qa" })).toBe(qa);
  expect(followMate({ ...list, default: null })).toBeNull();
  expect(followMate(null)).toBeNull();
});
