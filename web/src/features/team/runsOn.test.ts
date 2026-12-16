import { expect, test } from "bun:test";
import { choiceProblem, closestEffort, effortsFor, goneModel, pickModel, runsOnText, runsOnWarning, switchAi, aiStateText, type RunsOnAi } from "./runsOn";

const m = (id: string, label: string, efforts: string[], def = false, defaultEffort: string | null = null) => ({ id, label, efforts, default: def, defaultEffort });
const CLAUDE_EFF = ["low", "medium", "high", "xhigh", "max"];
const claude: RunsOnAi = { id: "claude", canRun: true, ready: true, why: null, atLimit: false, resetAt: null, efforts: CLAUDE_EFF,
  models: [m("fable", "Fable 5.2", CLAUDE_EFF), m("opus", "Opus 5.5", CLAUDE_EFF, true), m("sonnet", "Sonnet 5.5", CLAUDE_EFF)] };
const codex: RunsOnAi = { id: "codex", canRun: true, ready: true, why: null, atLimit: false, resetAt: null, efforts: ["minimal", "low", "medium", "high", "xhigh"],
  models: [m("gpt-6.3-astra", "GPT-6.3 Astra", ["low", "medium", "high", "xhigh"]), m("gpt-6.1-sol", "GPT-6.1 Sol", ["low", "medium", "high", "xhigh"], true, "medium"), m("gpt-6.1-mini", "GPT-6.1 Mini", ["low", "medium"])] };
const gemini: RunsOnAi = { id: "gemini", canRun: false, ready: false, why: "Gemini isn't installed on this Mac.", atLimit: false, resetAt: null, efforts: ["low", "medium", "high"], models: [] };

test("closest effort keeps each AI's names, a tie goes to the lower one (as the server)", () => {
  expect(closestEffort("max", codex.models[0].efforts)).toBe("xhigh");
  expect(closestEffort("ultra", CLAUDE_EFF)).toBe("max");
  expect(closestEffort("none", CLAUDE_EFF)).toBe("low");
  expect(closestEffort("high", ["medium", "xhigh"])).toBe("medium");
  expect(closestEffort(null, CLAUDE_EFF)).toBeNull();
});

test("picking another AI resets the model to its default and keeps the closest effort", () => {
  expect(switchAi(codex, "max")).toEqual({ provider: "codex", model: "gpt-6.1-sol", effort: "xhigh" });
  expect(switchAi(claude, "xhigh")).toEqual({ provider: "claude", model: "opus", effort: "xhigh" });
});

test("one tap on a model picks its AI too; an effort the model lacks moves to the closest", () => {
  expect(pickModel({ provider: "claude", model: "opus", effort: "max" }, codex, "gpt-6.3-astra")).toEqual({ provider: "codex", model: "gpt-6.3-astra", effort: "xhigh" });
  expect(pickModel({ provider: "codex", model: "gpt-6.3-astra", effort: "high" }, codex, "gpt-6.1-mini")).toEqual({ provider: "codex", model: "gpt-6.1-mini", effort: "medium" });
  expect(pickModel({ provider: "codex", model: null, effort: "high" }, codex, "gpt-6.3-astra").effort).toBe("high");
});

test("a choice the AI would refuse is named; a good one isn't", () => {
  expect(choiceProblem(codex, { provider: "codex", model: "opus", effort: null })).toContain("Codex has no model");
  expect(choiceProblem(codex, { provider: "codex", model: "gpt-6.1-mini", effort: "xhigh" })).toContain("doesn't take");
  expect(choiceProblem(gemini, { provider: "gemini", model: "gemini-4", effort: null })).toContain("hasn't listed its models");
  expect(choiceProblem(codex, { provider: "codex", model: "gpt-6.1-sol", effort: "high" })).toBeNull();
  expect(choiceProblem(gemini, { provider: "gemini", model: null, effort: "low" })).toBeNull();
  expect(effortsFor(codex, null)).toEqual(["low", "medium", "high", "xhigh"]);
});

test("a full Claude model id is one Claude takes, as the server does", () => {
  const v = { provider: "claude" as const, model: "claude-opus-4-1", effort: "high" };
  expect(goneModel(claude, v.model)).toBe(false);
  expect(choiceProblem(claude, v)).toBeNull();
  expect(goneModel(codex, v.model)).toBe(true);
  expect(choiceProblem(codex, { ...v, provider: "codex" })).toContain("Codex has no model");
});

test("a saved model the AI no longer lists says what runs instead", () => {
  const v = { provider: "codex" as const, model: "gpt-6.0-nova", effort: "high" };
  expect(goneModel(codex, v.model)).toBe(true);
  expect(goneModel(gemini, "x")).toBe(false);
  expect(runsOnWarning(codex, v, null, () => "")).toBe("GPT-6.0 Nova is gone, runs on GPT-6.1 Sol until you pick one.");
  expect(runsOnText(codex, v)).toBe("Codex · GPT-6.1 Sol · high effort");
});

test("the card and rows say what runs, and what happens when the AI can't", () => {
  expect(runsOnText(codex, { provider: "codex", model: "gpt-6.3-astra", effort: "high" })).toBe("Codex · GPT-6.3 Astra · high effort");
  expect(runsOnText(codex, { provider: "codex", model: null, effort: null })).toBe("Codex · GPT-6.1 Sol · medium effort");
  expect(runsOnText(claude, { provider: "claude", model: "sonnet", effort: "medium" }, true)).toBe("Claude · Sonnet 5.5 · medium");
  expect(runsOnWarning(gemini, { provider: "gemini", model: null, effort: "low" }, "Claude", () => ""))
    .toBe("Gemini isn't installed on this Mac. In a huddle it runs on Claude for the rest of that huddle.");
  const limited = { ...codex, canRun: false, atLimit: true, resetAt: "2026-12-16T14:20:00Z" };
  expect(aiStateText(limited, { installed: true, signedIn: true }, () => "14:20")).toEqual({ tone: "warn", label: "At limit till 14:20" });
  expect(aiStateText(gemini, { installed: false, signedIn: null }, () => "")).toEqual({ tone: "off", label: "Not installed" });
  expect(aiStateText({ ...gemini, ready: false }, { installed: true, signedIn: false }, () => "")).toEqual({ tone: "warn", label: "Not signed in" });
  expect(aiStateText(codex, null, () => "")).toEqual({ tone: "ok", label: "Signed in" });
});

test("a teammate's account: words and hint only with two or more accounts; Chrome sentence only off Chrome's account", async () => {
  const { teammateAccountHint, teammateAccountWords } = await import("./runsOn");
  const two = [{ id: "default", name: "A" }, { id: "b", name: "B" }];
  expect(teammateAccountWords("b", two)).toBe("only B");
  expect(teammateAccountWords(null, two)).toBeNull();
  expect(teammateAccountWords("b", [two[0]])).toBeNull();
  expect(teammateAccountHint("reviewer", "b", two, "default"))
    .toBe("If B runs out, @reviewer waits when B is back within 30 minutes, else moves to A with one note. On B it can't use Claude in Chrome.");
  expect(teammateAccountHint("reviewer", "default", two, "default"))
    .toBe("If A runs out, @reviewer waits when A is back within 30 minutes, else moves to B with one note.");
  expect(teammateAccountHint("reviewer", null, two, "default")).toBeNull();
  expect(teammateAccountHint("reviewer", "b", [two[1]], "default")).toBeNull();
  expect(teammateAccountHint("qa", "b", [...two, { id: "c", name: "C" }], "default")).toContain("else moves to another account");
});
