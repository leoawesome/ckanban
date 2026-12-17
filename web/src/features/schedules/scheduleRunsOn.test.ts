import { expect, test } from "bun:test";
import type { RunsOnAi } from "../team/runsOn";
import { accountWords, whoHint, whoInput, whoLine, whoOf, whoProblem, whoWarning } from "./scheduleRunsOn";

const m = (id: string, label: string, efforts: string[], def = false) => ({ id, label, efforts, default: def, defaultEffort: null });
const EFF = ["low", "medium", "high", "xhigh", "max"];
const claude: RunsOnAi = { id: "claude", canRun: true, ready: true, why: null, atLimit: false, resetAt: null, efforts: EFF,
  models: [m("opus", "Opus 5.5", EFF, true), m("sonnet", "Sonnet 5.5", EFF)] };
const codex: RunsOnAi = { id: "codex", canRun: false, ready: false, why: "Codex isn't signed in.", atLimit: false, resetAt: null, efforts: ["low", "medium", "high"],
  models: [m("gpt-6.1-sol", "GPT-6.1 Sol", ["low", "medium", "high"], true)] };
const ais = [claude, codex];
const accounts = [{ id: "default", name: "A" }, { id: "b", name: "B" }];
const mates = [{ name: "reviewer", provider: "claude" as const, model: "opus", effort: "high", about: "Reads a change" }];
const clock = () => "14:00";

test("a schedule saved before opens as Claude on either account with its old model", () => {
  expect(whoOf({ model: "sonnet" })).toEqual({ teammate: null, provider: "claude", model: "sonnet", effort: null, account: null });
  expect(whoOf(null)).toEqual({ teammate: null, provider: "claude", model: null, effort: null, account: null });
});

test("saving a teammate clears the AI fields; an account only goes with Claude", () => {
  expect(whoInput({ teammate: "qa", provider: "codex", model: "x", effort: "high", account: "b" }))
    .toEqual({ teammate: "qa", provider: null, model: null, effort: null, account: null });
  expect(whoInput({ teammate: null, provider: "codex", model: "gpt-6.1-sol", effort: "low", account: "b" }).account).toBeNull();
  expect(whoInput({ teammate: null, provider: "claude", model: "opus", effort: null, account: "b" }).account).toBe("b");
});

test("the list line names who runs it", () => {
  expect(whoLine(whoOf({ model: "opus" }), ais, mates, accounts)).toBe("Claude, either account · Opus 5.5");
  expect(whoLine(whoOf({ model: "opus", account: "b", effort: "high" }), ais, mates, accounts)).toBe("Claude, only B · Opus 5.5 · high");
  expect(whoLine(whoOf({ provider: "codex", effort: "medium" }), ais, mates, accounts)).toBe("Codex · GPT-6.1 Sol · medium");
  expect(whoLine(whoOf({ teammate: "reviewer" }), ais, mates, accounts)).toBe("@reviewer · Claude · Opus 5.5 · high");
  expect(whoLine(whoOf({ teammate: "gone" }), ais, mates, accounts)).toBe("@gone");
  expect(accountWords("default", accounts)).toBe("only A");
});

test("hints and warnings say what happens in plain words", () => {
  expect(whoHint(whoOf({}), accounts)).toContain("whichever Claude account");
  expect(whoHint(whoOf({ account: "b" }), accounts)).toBe("Always uses Claude account B. When B is at its limit, the run waits for it.");
  expect(whoWarning(whoOf({ teammate: "x" }), ais, accounts, { teammateGone: true, clock })).toContain("@x no longer exists");
  expect(whoWarning(whoOf({ teammate: "x" }), ais, accounts, { clock })).toBeNull();
  expect(whoWarning(whoOf({ provider: "codex" }), ais, accounts, { clock })).toBe("Codex isn't signed in. Runs wait until it can.");
  expect(whoWarning(whoOf({ account: "c" }), ais, accounts, { clock })).toContain("isn't on this Mac");
  expect(whoWarning(whoOf({ model: "opus" }), ais, accounts, { clock })).toBeNull();
  const limited = [{ ...claude, canRun: false, atLimit: true, resetAt: "2026-12-16T14:00:00Z" }];
  expect(whoWarning(whoOf({}), limited, accounts, { clock })).toBeNull();
  expect(whoWarning(whoOf({ account: "b" }), limited, accounts, { clock })).toBe("Claude is at its usage limit till 14:00. Runs wait for it.");
});

test("a teammate pick can always be confirmed; an AI pick the AI refuses can't", () => {
  expect(whoProblem(whoOf({ teammate: "reviewer" }), ais)).toBeNull();
  expect(whoProblem(whoOf({ provider: "codex", model: "opus" }), ais)).toContain("Codex has no model");
});
