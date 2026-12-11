import { describe, expect, test } from "bun:test";
import { botGroupTitle, botMatches, codexListed } from "./teamText";

describe("codexListed", () => {
  test("shown when installed, or when a look or name is saved for it", () => {
    expect(codexListed(true, {})).toBe(true);
    expect(codexListed(false, { codex: { name: "Owl" } })).toBe(true);
    expect(codexListed(false, { codex: {} })).toBe(true);
    expect(codexListed(false, { claude: { animal: "fox" } })).toBe(false);
  });
});

describe("botMatches", () => {
  test("empty filter matches", () => expect(botMatches("", "codex", "Codex", "x")).toBe(true));
  test("matches the id, the shown name or the role line", () => {
    expect(botMatches("cod", "codex", "Hoot", "Runs tickets you give to Codex")).toBe(true);
    expect(botMatches("hoo", "codex", "Hoot", "Runs")).toBe(true);
    expect(botMatches("give", "codex", "Codex", "Runs tickets you give to Codex")).toBe(true);
    expect(botMatches("zzz", "codex", "Codex", "Runs tickets you give to Codex")).toBe(false);
  });
});

describe("botGroupTitle", () => {
  test("AI over both bots, else the one bot's name", () => {
    expect(botGroupTitle(true, true)).toBe("AI");
    expect(botGroupTitle(true, false)).toBe("Claude");
    expect(botGroupTitle(false, true)).toBe("Codex");
  });
});
