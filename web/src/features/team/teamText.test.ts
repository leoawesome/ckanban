import { describe, expect, test } from "bun:test";
import { botGroupTitle, botMatches, codexListed, editorBlocker } from "./teamText";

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

describe("editorBlocker", () => {
  const base = { isNew: true, from: "", taken: ["main", "pat", "designer"], problem: null };
  test("a new teammate can't take a name the user already has", () => {
    expect(editorBlocker({ name: "pat", prompt: "Hi." }, base)).toBe("You already have @pat. Pick another name.");
    expect(editorBlocker({ name: "sam", prompt: "Hi." }, base)).toBeNull();
  });
  test("the name counts as the server saves it, whatever was typed", () => {
    for (const name of ["pat!", "pat.", "pat_", "-pat", " Pat "]) expect(editorBlocker({ name, prompt: "Hi." }, base)).toBe("You already have @pat. Pick another name.");
    expect(editorBlocker({ name: "pat!", prompt: "Hi." }, { ...base, isNew: false, from: "pat" })).toBeNull();
    expect(editorBlocker({ name: "!!", prompt: "Hi." }, base)).toBe("Add a name to save.");
  });
  test("a rename can't take another teammate's name; keeping its own is fine", () => {
    const edit = { ...base, isNew: false, from: "pat" };
    expect(editorBlocker({ name: "pat", prompt: "Hi." }, edit)).toBeNull();
    expect(editorBlocker({ name: "designer", prompt: "Hi." }, edit)).toBe("You already have @designer. Pick another name.");
  });
  test("a prompt over the server's 8000 characters is stopped before the save", () => {
    expect(editorBlocker({ name: "sam", prompt: "x".repeat(8001) }, base)).toBe("Keep \"Who it is and what it does\" under 8,000 characters (now 8,001).");
    expect(editorBlocker({ name: "sam", prompt: "x".repeat(8000) }, base)).toBeNull();
  });
  test("the empty fields and the AI's problem come first", () => {
    expect(editorBlocker({ name: " ", prompt: "Hi." }, base)).toBe("Add a name to save.");
    expect(editorBlocker({ name: "sam", prompt: "" }, base)).toBe("Say who it is and what it does to save.");
    expect(editorBlocker({ name: "sam", prompt: "Hi." }, { ...base, problem: "Codex has no model." })).toBe("Codex has no model.");
  });
});
