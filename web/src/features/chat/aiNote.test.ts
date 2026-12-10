import { expect, test } from "bun:test";
import { aiNoteText } from "./aiNote";

test("the Codex line says what the ticket can't do", () => {
  const none = { rewind: false, slashCommands: false };
  expect(aiNoteText("Codex", none, false)).toBe("Runs on Codex: rewind, fork and the / menu aren't available on this ticket.");
  expect(aiNoteText("Codex", none, true)).toBe("Runs on Codex. Rewind and fork aren't available.");
  expect(aiNoteText("Hoot", { rewind: true, slashCommands: false }, false)).toBe("Runs on Hoot: the / menu isn't available on this ticket.");
  expect(aiNoteText("Codex", { rewind: true, slashCommands: true }, false)).toBe("Runs on Codex.");
});
