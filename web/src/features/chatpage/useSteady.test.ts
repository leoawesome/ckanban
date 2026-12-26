import { expect, test } from "bun:test";
import type { PageChat } from "../../lib/api";
import { modelWords } from "./modelWords";
import { inOrder } from "./useSteady";

test("the kept order stays, a new teammate comes last and one that is gone leaves no gap", () => {
  const c = (l: string) => [...l].map((bot) => ({ bot }) as PageChat);
  expect(inOrder(c("dbaxc"), ["a", "b", "gone", "c", "d"]).map((x) => x.bot).join("")).toBe("abcdx");
});

test("the model in Team's words, without its AI's name and the effort", () => {
  const r = { ai: "claude", aiName: "Claude", model: "opus", effort: "high", modelLabel: "Claude Opus 5.6" } as const;
  expect(modelWords(r)).toBe("Opus 5.6");
  expect(modelWords({ ...r, ai: "codex", aiName: "Codex", model: null, modelLabel: "Codex GPT-6.1 Sol" })).toBe("Codex default");
  expect(modelWords(undefined)).toBe("");
});
