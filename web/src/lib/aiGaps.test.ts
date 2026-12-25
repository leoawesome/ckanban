import { expect, test } from "bun:test";
import { aiGaps, aiNoteText, gapReason } from "./aiGaps";

const off = { contextPanel: false, artifacts: false, slashCommands: false, browser: false };
const codex = { ...off, rewind: true, branch: true, terminal: true, contextTotal: true, usageMeter: true, connections: false };
const gemini = { ...codex, rewind: false };

test("the top line lists what each AI can't do", () => {
  expect(aiNoteText("Codex", codex)).toBe("Runs on Codex: the / menu, published web pages and its own browser aren't available.");
  expect(aiNoteText("Gemini", gemini)).toBe("Runs on Gemini: rewind, fork from here, the / menu, published web pages and its own browser aren't available.");
  expect(aiNoteText("Hoot", { slashCommands: false })).toBe("Runs on Hoot: the / menu isn't available.");
  expect(aiNoteText("Codex", {})).toBe("Runs on Codex.");
});

test("Claude has no gaps; each gap has a plain reason naming the AI", () => {
  const all = Object.fromEntries(Object.keys(gemini).map((k) => [k, true]));
  expect(aiGaps(all)).toEqual([]);
  expect(aiGaps(gemini)).toEqual(["rewind", "slashCommands", "artifacts", "browser", "contextPanel"]);
  expect(gapReason("rewind", "Grok")).toBe("Grok can't go back to an earlier message: its program has no way to cut a chat.");
  expect(aiGaps({ ...all, aside: false })).toEqual(["aside"]);
  expect(gapReason("aside", "Grok")).toBe("Grok can't copy its chat while it works. Ask in this chat, or wait until it has finished.");
  expect(gapReason("artifacts", "Grok")).toBe("Grok can't publish web pages.");
});

test("browser access depends on what the board provides for the ticket", () => {
  for (const name of ["Codex", "Gemini", "Grok"]) {
    expect(gapReason("browser", name)).toBe(
      `${name} can use a browser if the board provides one for this ticket. It has no browser of its own.`,
    );
  }
});
