import { expect, test } from "bun:test";
import type { RunsOnAi } from "../team/runsOn";
import { whoHint, whoInput, whoLine, whoOf, whoProblem, whoWarning } from "./scheduleRunsOn";

const m = (id: string, label: string, efforts: string[], def = false) => ({ id, label, efforts, default: def, defaultEffort: null });
const EFF = ["low", "medium", "high", "xhigh", "max"];
const claude: RunsOnAi = { id: "claude", canRun: true, ready: true, why: null, atLimit: false, resetAt: null, efforts: EFF,
  models: [m("opus", "Opus 5.5", EFF, true), m("sonnet", "Sonnet 5.5", EFF)] };
const codex: RunsOnAi = { id: "codex", canRun: false, ready: false, why: "Codex isn't signed in.", atLimit: false, resetAt: null, efforts: ["low", "medium", "high"],
  models: [m("gpt-6.1-sol", "GPT-6.1 Sol", ["low", "medium", "high"], true)] };
const ais = [claude, codex];
const mates = [{ name: "reviewer", provider: "claude" as const, model: "opus", effort: "high", about: "Reads a change" }];
const clock = () => "14:00";

test("a schedule saved before opens as Claude with its old model", () => {
  expect(whoOf({ model: "sonnet" })).toEqual({ teammate: null, provider: "claude", model: "sonnet", effort: null });
  expect(whoOf(null)).toEqual({ teammate: null, provider: "claude", model: null, effort: null });
});

test("saving a teammate clears the AI fields", () => {
  expect(whoInput({ teammate: "qa", provider: "codex", model: "x", effort: "high" }))
    .toEqual({ teammate: "qa", provider: null, model: null, effort: null });
});

test("the list line names who runs it", () => {
  expect(whoLine(whoOf({ model: "opus" }), ais, mates)).toBe("Claude · Opus 5.5");
  expect(whoLine(whoOf({ model: "opus", effort: "high" }), ais, mates)).toBe("Claude · Opus 5.5 · high");
  expect(whoLine(whoOf({ provider: "codex", effort: "medium" }), ais, mates)).toBe("Codex · GPT-6.1 Sol · medium");
  expect(whoLine(whoOf({ teammate: "reviewer" }), ais, mates)).toBe("@reviewer · Claude · Opus 5.5 · high");
  expect(whoLine(whoOf({ teammate: "gone" }), ais, mates)).toBe("@gone");
});

test("hints and warnings say what happens in plain words", () => {
  expect(whoHint(whoOf({}))).toContain("When Claude can");
  expect(whoWarning(whoOf({ teammate: "x" }), ais, { teammateGone: true, clock })).toContain("@x no longer exists");
  expect(whoWarning(whoOf({ teammate: "x" }), ais, { clock })).toBeNull();
  expect(whoWarning(whoOf({ provider: "codex" }), ais, { clock })).toBe("Codex isn't signed in. Runs wait until it can.");
  expect(whoWarning(whoOf({ model: "opus" }), ais, { clock })).toBeNull();
  const limited = [{ ...claude, canRun: false, atLimit: true, resetAt: "2026-12-16T14:00:00Z" }];
  expect(whoWarning(whoOf({  }), limited, { clock })).toBe("Claude is at its usage limit till 14:00. Runs wait for it.");
});

test("a teammate pick can always be confirmed; an AI pick the AI refuses can't", () => {
  expect(whoProblem(whoOf({ teammate: "reviewer" }), ais)).toBeNull();
  expect(whoProblem(whoOf({ provider: "codex", model: "opus" }), ais)).toContain("Codex has no model");
});

test("saving an old schedule drops its account pick", () => {
  const legacy = { model: "opus", account: "b" };
  expect(whoInput(whoOf(legacy))).toEqual({ teammate: null, provider: "claude", model: "opus", effort: null });
});
