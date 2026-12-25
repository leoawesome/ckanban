import { describe, expect, test } from "bun:test";
import { aiEfforts, aiFixed, aiModelLabel, aiModelOptions, defaultAiModel, plainModelName } from "./aiModels";
import type { ProviderInfo } from "./api/types/providers";

const codex = {
  id: "codex", name: "Codex", installed: true, signedIn: true, account: null, plan: null, usage: null,
  capabilities: { contextPanel: false, rewind: false, branch: false, terminal: false, connections: false, usageMeter: false, artifacts: false, slashCommands: false, contextTotal: false, aside: false, browser: false, steer: false },
  models: [
    { id: "gpt-5.5-codex", label: "GPT-5.5 Codex", efforts: ["low", "medium", "high"], default: true },
    { id: "gpt-5.5-codex-mini", label: "GPT-5.5 Codex mini", efforts: ["medium"], default: false },
  ],
} as ProviderInfo;

test("model lists and words follow the AI", () => {
  expect(aiModelOptions("codex", codex).map((o) => o.label)).toEqual(["GPT-5.5 Codex", "GPT-5.5 Codex Mini"]);
  expect(aiModelOptions("codex", codex, "gpt-old").at(-1)).toEqual({ value: "gpt-old", label: "gpt-old" });
  expect(aiModelOptions("claude", null).map((o) => o.value)).toContain("opus");
  expect(aiModelLabel("codex", "gpt-5.5-codex", codex)).toBe("GPT-5.5 Codex");
  expect(aiModelLabel("claude", "sonnet", null)).toBe("Sonnet 5.5");
  expect(defaultAiModel(codex)).toBe("gpt-5.5-codex");
  expect(aiEfforts("codex", codex, "gpt-5.5-codex-mini")).toEqual(["medium"]);
  expect(aiEfforts("codex", codex, null)).toEqual(["low", "medium", "high"]);
  expect(aiEfforts("claude", null)).toContain("max");
});

test("the AI is fixed once the first conversation started", () => {
  expect(aiFixed({})).toBe(false);
  expect(aiFixed({ conversationProvider: "codex" })).toBe(true);
  expect(aiFixed({ sessionId: "abc" })).toBe(true);
});

describe("plainModelName", () => {
  test("every AI's model names read one plain way", () => {
    const cases: [string, string][] = [
      ["gpt-5.6-sol", "GPT-5.6 Sol"], ["GPT-6.3-Astra", "GPT-6.3 Astra"], ["GPT-6.1 Terra", "GPT-6.1 Terra"],
      ["gemini-4-hydrogen", "Gemini 4 Hydrogen"], ["grok-4.7", "Grok 4.7"], ["o3-mini", "o3 Mini"],
    ];
    for (const [given, want] of cases) expect(plainModelName(given)).toBe(want);
  });

  test("a model the list doesn't know, or labels it oddly, still reads plainly", () => {
    const info = { id: "codex", models: [{ id: "gpt-6.3-astra", label: "GPT-6.3-Astra", efforts: [], default: true }] } as unknown as ProviderInfo;
    expect(aiModelLabel("codex", "gpt-6.3-astra", info)).toBe("GPT-6.3 Astra");
    expect(aiModelLabel("codex", "gpt-5.6-sol", info)).toBe("GPT-5.6 Sol");
    expect(aiModelOptions("codex", info).map((o) => o.label)).toEqual(["GPT-6.3 Astra"]);
  });
});
