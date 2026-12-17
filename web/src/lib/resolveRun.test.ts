import { expect, test } from "bun:test";
import { modelLabel, resolveRun, runText } from "./models";

const board = { model: "opus", mainModel: "sonnet", effort: "medium", ultracode: false };

test("a ticket's own model and effort win", () => {
  expect(resolveRun({ model: "haiku", effort: "high", main: true }, board)).toEqual({ model: "haiku", effort: "high", ultracode: false });
});

test("a main ticket without its own model uses the board's Main ticket model", () => {
  expect(resolveRun({ main: true }, board)).toEqual({ model: "sonnet", effort: "medium", ultracode: false });
});

test("a tool ticket shows its kind's model (written on it when made), else the board's, never the Main ticket model", () => {
  expect(resolveRun({ model: "opus", effort: "medium" }, { ...board, model: "haiku" }).model).toBe("opus");
  expect(resolveRun({}, board)).toEqual({ model: "opus", effort: "medium", ultracode: false });
});

test("no board model or effort: Claude Code's own defaults, else null", () => {
  expect(resolveRun({ main: true }, {}, { model: "fable", effort: "xhigh" })).toEqual({ model: "fable", effort: "xhigh", ultracode: false });
  expect(resolveRun({ effort: "low" }, { model: "opus" }, { model: "fable", effort: "xhigh" })).toEqual({ model: "opus", effort: "low", ultracode: false });
  expect(resolveRun({}, null)).toEqual({ model: null, effort: null, ultracode: false });
  expect(modelLabel(null)).toBe("Default model");
});

test("ultracode saved as the effort reads as xhigh with ultracode on; the ticket's switch wins", () => {
  expect(resolveRun({ effort: "ultracode" }, board)).toEqual({ model: "opus", effort: "xhigh", ultracode: true });
  expect(resolveRun({}, { effort: "ultracode" })).toEqual({ model: null, effort: "xhigh", ultracode: true });
  expect(resolveRun({ effort: "ultracode", ultracode: false }, board).ultracode).toBe(false);
  expect(resolveRun({ effort: "low" }, { effort: "ultracode" })).toEqual({ model: null, effort: "low", ultracode: true });
});

test("row text", () => {
  expect(runText({ model: "sonnet", effort: "medium", ultracode: false })).toBe("Sonnet 5.5 · medium");
  expect(runText({ model: "fable", effort: "xhigh", ultracode: true })).toBe("Fable 5.2 · xhigh · ultracode");
  expect(runText({ model: null, effort: null, ultracode: false })).toBe("Default model · default effort");
});

const astra = { id: "gpt-6.3-astra", label: "GPT-6.3 Astra", efforts: ["medium", "xhigh"], default: true, defaultEffort: "medium" };
test("Auto huddle improvement keeps the main's XHigh and both Codex tasks' recorded Medium", () => {
  const profile = { model: null, effort: null, codexModel: astra.id };
  const claude = { model: "opus", effort: "xhigh" };
  const main = { provider: "codex" as const, main: true, effort: "xhigh" };
  const tasks = ["fix", "test"].map(kind => ({ kind, provider: "codex" as const, model: astra.id }));
  expect([main, ...tasks].map(t => resolveRun(t, profile, claude, [astra]))).toEqual([
    { model: astra.id, effort: "xhigh", ultracode: false },
    { model: astra.id, effort: "medium", ultracode: false },
    { model: astra.id, effort: "medium", ultracode: false },
  ]);
});

test("mixed providers use their own defaults independently, even with partial overrides", () => {
  const p = { ...board, ultracode: true, codexModel: "other", geminiEffort: "high" };
  const c = { provider: "codex" as const, main: true };
  const models = [astra, { ...astra, id: "other", default: false, defaultEffort: "low" }];
  expect(resolveRun(c, p, null, models)).toEqual({ model: "other", effort: "low", ultracode: false });
  expect(resolveRun({ ...c, effort: "high" }, p)).toEqual({ model: "other", effort: "high", ultracode: false });
  expect(resolveRun({ ...c, model: astra.id }, { ...p, codexEffort: "low" }, null, models).effort).toBe("low");
  expect(resolveRun(c, board, null, models).model).toBe(astra.id);
  expect(runText(resolveRun({ provider: "gemini" }, p))).toBe("Default model · high");
  expect(runText(resolveRun({ ...c, model: "custom" }, p, null, models))).toBe("custom · default effort");
  expect(runText(resolveRun(c, board, null, [models[1]]))).toBe("Default model · default effort");
  expect(resolveRun({ provider: "claude", main: true }, p)).toEqual({ model: "sonnet", effort: "medium", ultracode: true });
});

test("a teammate fills only missing settings and a custom Claude model beats mainModel", () => {
  const mate = { model: "haiku", effort: "high", custom: true };
  expect(resolveRun({ main: true }, board, null, [], mate).model).toBe("haiku");
  expect(resolveRun({ main: true }, board, null, [], { ...mate, custom: false }).model).toBe("sonnet");
  expect(resolveRun({ provider: "codex", model: astra.id }, board, null, [astra], { ...mate, model: "other" }))
    .toEqual({ model: astra.id, effort: "high", ultracode: false });
});
