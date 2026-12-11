import { expect, test } from "bun:test";
import { aiGaps, aiNoteText, gapReason } from "./aiGaps";

const off = { contextPanel: false, artifacts: false, slashCommands: false, browser: false };
const codex = { ...off, rewind: true, branch: true, terminal: true, contextTotal: true, usageMeter: true, connections: false };
const gemini = { ...codex, rewind: false };

test("the top line lists what each AI can't do", () => {
  expect(aiNoteText("Codex", codex)).toBe("Runs on Codex: the / menu, claude.ai pages and its own browser aren't available.");
  expect(aiNoteText("Gemini", gemini)).toBe("Runs on Gemini: rewind, fork from here, the / menu, claude.ai pages and its own browser aren't available.");
  expect(aiNoteText("Hoot", { slashCommands: false })).toBe("Runs on Hoot: the / menu isn't available.");
  expect(aiNoteText("Codex", {})).toBe("Runs on Codex.");
});

test("Claude has no gaps; each gap has a plain reason naming the AI", () => {
  const all = Object.fromEntries(Object.keys(gemini).map((k) => [k, true]));
  expect(aiGaps(all)).toEqual([]);
  expect(aiGaps(gemini)).toEqual(["rewind", "slashCommands", "artifacts", "browser", "contextPanel"]);
  expect(gapReason("rewind", "Grok")).toBe("Grok can't go back to an earlier message: its program has no way to cut a chat.");
  expect(gapReason("artifacts", "Grok")).toBe("Only Claude tickets can publish claude.ai pages.");
  expect(gapReason("browser", "Grok")).toBe("Grok can't drive a browser here; it can read pages and search the web.");
});
