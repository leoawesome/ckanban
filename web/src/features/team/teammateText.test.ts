import { expect, test } from "bun:test";
import type { RunsOnAi } from "./runsOn";
import { firstSentence, proposedRunsOnText, proposedTeammate, savedText, teammateDiff, teammateMeta, type TeammateDraft } from "./teammateText";

const ais: RunsOnAi[] = [
  { id: "claude", canRun: true, ready: true, why: null, atLimit: false, resetAt: null, efforts: ["low", "medium", "high", "xhigh", "max"],
    models: [{ id: "opus", label: "Opus", efforts: ["low", "medium", "high", "xhigh", "max"], default: true, defaultEffort: "high" }, { id: "sonnet", label: "Sonnet", efforts: ["low", "medium", "high"], default: false }] },
  { id: "codex", canRun: true, ready: true, why: null, atLimit: false, resetAt: null, efforts: ["low", "medium", "high", "xhigh"],
    models: [{ id: "gpt-6.3-astra", label: "GPT-6.3 Astra", efforts: ["low", "medium", "high", "xhigh"], default: true, defaultEffort: "medium" }, { id: "gpt-6.1-sol", label: "GPT-6.1 Sol", efforts: ["low", "medium", "high"], default: false }] },
] as RunsOnAi[];

const qa: TeammateDraft = { name: "qa", prompt: "Test the work.", provider: "claude", model: null, effort: "max", mode: "monitor", lead: false, canEdit: false, workspace: "shared" };

test("a new teammate on Codex: its AI, the AI's default model by name, its effort; no label, no board's model", () => {
  const t = proposedTeammate({ name: "designer", prompt: "Draw the screens. Then check them on a phone.", provider: "codex", effort: "high", why: "w" }, null, ais, "claude");
  expect(t).toEqual({ name: "designer", prompt: "Draw the screens. Then check them on a phone.", provider: "codex", model: null, effort: "high", mode: "tagged", lead: false, canEdit: false, workspace: "shared" });
  expect(proposedRunsOnText(t, ais)).toBe("Codex · GPT-6.3 Astra · high effort");
  expect(teammateMeta(t)).toBe("Wakes when @mentioned · reads only");
  expect(firstSentence(t.prompt)).toBe("Draw the screens.");
});

test("a new teammate naming no AI gets the gallery's, or Claude for a Claude model", () => {
  const plain = proposedTeammate({ name: "wa-watcher", prompt: "Draft replies.", why: "w" }, null, ais, "codex");
  expect(plain).toMatchObject({ provider: "codex", model: null, effort: null });
  expect(proposedRunsOnText(plain, ais)).toBe("Codex · GPT-6.3 Astra · medium effort");
  expect(proposedTeammate({ name: "w", prompt: "p", model: "sonnet", why: "w" }, null, ais, "codex").provider).toBe("claude");
  const eng = proposedTeammate({ name: "eng", prompt: "p", workspace: "own", lead: true, why: "w" }, null, ais, "claude");
  expect(teammateMeta(eng)).toBe("Wakes when @mentioned · changes files (own copy, hands them in) · lead");
});

test("the AI isn't guessed: unknown while the gallery loads, and for @main (the ticket's own AI)", () => {
  const loading = proposedTeammate({ name: "w", prompt: "p", why: "w" }, null, null, null);
  expect(loading.provider).toBeNull();
  expect(proposedRunsOnText(loading, null)).toBeNull();
  const main: TeammateDraft = { ...qa, name: "main", provider: null, effort: null };
  const next = proposedTeammate({ name: "main", prompt: "Run the room.", why: "w" }, main, ais, "codex");
  expect(next.provider).toBeNull();
  expect(teammateDiff(next, main, ais).map((d) => d.text)).toEqual(["prompt: Test the work.", "prompt: Run the room."]);
  // A Claude model doesn't put it on a Claude that can't run here.
  const codexOnly = ais.map((a) => (a.id === "claude" ? { ...a, canRun: false } : a));
  expect(proposedTeammate({ name: "w", prompt: "p", model: "opus", why: "w" }, null, codexOnly, "codex").provider).toBe("codex");
});

test("a change keeps the existing teammate's values and lists what differs", () => {
  const next = proposedTeammate({ name: "qa", prompt: "Test the work. Test in light and dark mode for every UI change.", mode: "tagged", why: "w" }, qa, ais);
  expect(next).toMatchObject({ provider: "claude", mode: "tagged", model: null, effort: "max", workspace: "shared" });
  expect(teammateDiff(next, qa, ais)).toEqual([
    { kind: "-", text: "mode: Gets every message" },
    { kind: "+", text: "mode: Wakes when @mentioned" },
    { kind: "+", text: "prompt: …Test in light and dark mode for every UI change." },
  ]);
  expect(teammateDiff(proposedTeammate({ name: "qa", prompt: "Test the work.", why: "w" }, qa, ais), qa, ais)).toEqual([]);
});

test("moving an existing teammate to Codex: AI, model and effort in the diff, fitted as the server saves it", () => {
  const next = proposedTeammate({ name: "qa", prompt: "Test the work.", provider: "codex", why: "w" }, qa, ais);
  // max isn't a Codex effort: the closest one it offers.
  expect(next).toMatchObject({ provider: "codex", model: null, effort: "xhigh" });
  expect(teammateDiff(next, qa, ais)).toEqual([
    { kind: "-", text: "AI: Claude" },
    { kind: "+", text: "AI: Codex" },
    { kind: "-", text: "model: Opus" },
    { kind: "+", text: "model: GPT-6.3 Astra" },
    { kind: "-", text: "effort: max effort" },
    { kind: "+", text: "effort: xhigh effort" },
  ]);
  // A Claude model kept over a switch to Codex becomes Codex's default.
  const sonnet = proposedTeammate({ name: "qa", prompt: "p", provider: "codex", why: "w" }, { ...qa, model: "sonnet", effort: null }, ais);
  expect(sonnet).toMatchObject({ provider: "codex", model: "gpt-6.3-astra" });
  const model = proposedTeammate({ name: "qa", prompt: "Test the work.", model: "gpt-6.1-sol", provider: "codex", effort: "low", why: "w" }, qa, ais);
  expect(teammateDiff(model, qa, ais).filter((d) => d.kind === "+").map((d) => d.text)).toEqual(["AI: Codex", "model: GPT-6.1 Sol", "effort: low effort"]);
});

test("savedText", () => {
  expect(savedText("wa-watcher", "global")).toBe("@wa-watcher · all boards");
  expect(savedText("qa", "board")).toBe("@qa · this board");
});
