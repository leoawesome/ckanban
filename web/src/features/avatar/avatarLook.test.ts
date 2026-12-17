import { describe, expect, test } from "bun:test";
import { ANIMALS, animalMarkup, tileOf } from "./animals";
import {
  AI_LOOKS, aiAnimals, aiBadgeSize, AVATAR_ANIMALS, AVATAR_MOODS, AVATAR_TILES, avatarFor, avatarKey, CLAUDE_LOOK, galleryLook, usedByText, claudeName, cleanAvatarLook, cleanClaudeName, defaultAvatar, hashedLook, lookLeftBehind, TEAMMATE_LOOKS, YOU_LOOK,
} from "./avatarLook";

test("the lists, in the order the server has them", () => {
  expect([...AVATAR_ANIMALS]).toEqual(["penguin", "lion", "tiger", "fox", "panda", "owl", "cat", "bear", "rabbit", "koala", "frog", "dog"]);
  expect([...AVATAR_TILES]).toEqual(["black", "white", "cream", "sky", "navy", "teal", "forest", "mint", "sand", "coral", "violet"]);
});

test("defaults: Claude, you and every built-in teammate", () => {
  expect(defaultAvatar("claude")).toEqual({ animal: "fox", tile: "cream" });
  expect(defaultAvatar("you")).toEqual({ animal: "penguin", tile: "sky" });
  expect(defaultAvatar({ handle: "x", kind: "human" })).toEqual(YOU_LOOK);
  const want: Record<string, string> = {
    main: "lion/navy", facilitator: "koala/mint", reviewer: "panda/violet", qa: "cat/teal", "qa-lead": "cat/navy", engineer: "bear/sky",
    designer: "rabbit/coral", security: "tiger/forest", researcher: "panda/forest", "ux-critic": "frog/white", "blast-radius": "dog/sand",
    breaker: "tiger/black", ponytail: "rabbit/violet",
  };
  for (const [who, l] of Object.entries(want)) expect(`${defaultAvatar(who).animal}/${defaultAvatar(who).tile}`).toBe(l);
  // A numbered handle, a preset and a custom role's words find the built-in look.
  expect(defaultAvatar("qa-2")).toEqual(TEAMMATE_LOOKS.qa);
  expect(defaultAvatar({ handle: "bob", preset: "reviewer" })).toEqual(TEAMMATE_LOOKS.reviewer);
  expect(defaultAvatar({ handle: "sec", role: "Security reviewer" })).toEqual(TEAMMATE_LOOKS.security);
});

test("teammates sharing an animal have different tiles, and none looks like Claude or you", () => {
  const seen = new Set<string>();
  for (const l of Object.values(TEAMMATE_LOOKS)) {
    const k = `${l.animal}/${l.tile}`;
    expect(seen.has(k)).toBe(false);
    seen.add(k);
    expect(k).not.toBe(`${CLAUDE_LOOK.animal}/${CLAUDE_LOOK.tile}`);
    expect(k).not.toBe(`${YOU_LOOK.animal}/${YOU_LOOK.tile}`);
  }
});

test("an unknown teammate gets a stable look from its name, never Claude's or yours", () => {
  const a = defaultAvatar("visionary");
  expect(defaultAvatar("visionary")).toEqual(a);
  expect(defaultAvatar("visionary-3")).toEqual(a);
  expect(defaultAvatar({ handle: "visionary-2", role: "Product visionary" })).toEqual(a);
  expect(AVATAR_ANIMALS).toContain(a.animal);
  expect(AVATAR_TILES).toContain(a.tile);
  const looks = new Set<string>();
  for (let i = 0; i < 2000; i++) {
    const l = hashedLook(`helper${i}`);
    looks.add(`${l.animal}/${l.tile}`);
    expect(l).not.toEqual(CLAUDE_LOOK);
    expect(l).not.toEqual(YOU_LOOK);
  }
  // The name spreads over the animals and tiles (not stuck on a few).
  expect(new Set([...looks].map((k) => k.split("/")[0])).size).toBe(AVATAR_ANIMALS.length);
  // Every tile but cream, which came later: hashed looks keep the older list so none changed when it came.
  expect(new Set([...looks].map((k) => k.split("/")[1])).size).toBe(AVATAR_TILES.length - 1);
});

test("the clean rule: a known animal and tile only, exact match", () => {
  expect(cleanAvatarLook({ animal: "owl", tile: "mint" })).toEqual({ animal: "owl", tile: "mint" });
  expect(cleanAvatarLook({ animal: "Owl", tile: "MINT" })).toEqual({});
  expect(cleanAvatarLook({ animal: "unicorn", tile: "gold", extra: 1 })).toEqual({});
  expect(cleanAvatarLook({ animal: "cat" })).toEqual({ animal: "cat" });
  expect(cleanAvatarLook(null)).toEqual({});
  expect(cleanAvatarLook(["owl"])).toEqual({});
  expect(cleanAvatarLook("owl")).toEqual({});
});

test("a saved choice goes over the default, field by field; a missing field is the bot's default", () => {
  expect(avatarFor("claude", { claude: { animal: "owl" } })).toEqual({ animal: "owl", tile: "cream" });
  expect(avatarFor("qa", { qa: { tile: "coral" } })).toEqual({ animal: "cat", tile: "coral" });
  // Saved under the handle without -N, and under the preset.
  expect(avatarFor("qa-2", { qa: { animal: "dog" } })).toEqual({ animal: "dog", tile: "teal" });
  expect(avatarFor({ handle: "bob", preset: "reviewer" }, { reviewer: { animal: "frog" } }).animal).toBe("frog");
  expect(avatarKey({ handle: "bob-2", preset: "reviewer" })).toBe("reviewer");
  expect(avatarKey("qa-2")).toBe("qa-2");
  expect(avatarFor("claude", null)).toEqual(CLAUDE_LOOK);
});

test("an old cartoon entry shows the bot's default animal", () => {
  const old = { face: "robot", color: "#2b5fb8", hair: "short", hat: "crown", accessory: "glasses", eyes: "big", detail: "blush", background: "fade" };
  expect(avatarFor("reviewer", { reviewer: old as never })).toEqual(TEAMMATE_LOOKS.reviewer);
  expect(avatarFor("claude", { claude: { ...old, name: "Max" } as never })).toEqual(CLAUDE_LOOK);
});

test("Claude's name is kept as before", () => {
  expect(claudeName({ claude: { name: "Max" } })).toBe("Max");
  expect(claudeName({ claude: { name: "Max", animal: "owl" } })).toBe("Max");
  expect(claudeName({ claude: { name: "claude" } })).toBe("Claude");
  expect(claudeName({})).toBe("Claude");
  expect(claudeName(null)).toBe("Claude");
  expect(cleanClaudeName("  Max\n  the   bot ")).toBe("Max the bot");
  expect(cleanClaudeName("x".repeat(40))).toHaveLength(24);
  expect(cleanClaudeName(5)).toBe("");
});

test("every animal draws in every mood, and every tile has its colours", () => {
  for (const a of AVATAR_ANIMALS) {
    expect(AVATAR_TILES).toContain(ANIMALS[a].tile);
    for (const m of AVATAR_MOODS) expect(animalMarkup(a, m)).toMatch(/^<.*>$/s);
  }
  for (const t of AVATAR_TILES) {
    const c = tileOf(t);
    expect(c.a).toMatch(/^#[0-9a-f]{6}$/);
    expect(c.b).toMatch(/^#[0-9a-f]{6}$/);
  }
  expect(tileOf("white").edge).toBeTruthy();
});

test("every animal a bot can pick has a 3D model, and no 3D model is left out of the picker", async () => {
  // An animal added to one list only would stay flat forever (or never be pickable).
  const { ANIMALS_3D_NAMES, ANIMALS_3D } = await import("./three/animals3d");
  expect([...ANIMALS_3D_NAMES].sort()).toEqual([...AVATAR_ANIMALS].sort());
  for (const a of AVATAR_ANIMALS) expect(ANIMALS_3D[a]).toBeTruthy();
});

test("Claude's default is the fox on cream; a saved look still wins", () => {
  expect(CLAUDE_LOOK).toEqual({ animal: "fox", tile: "cream" });
  expect(avatarFor("claude", null)).toEqual({ animal: "fox", tile: "cream" });
  expect(avatarFor("claude", { claude: { animal: "fox", tile: "navy" } })).toEqual({ animal: "fox", tile: "navy" });
  // The cream gradient (its edge comes from styles.css, per theme).
  expect(tileOf("cream")).toEqual({ a: "#fbf1e3", b: "#f1dcc0" });
  // Lion and frog stay on navy, and no teammate's hashed look lands on cream or on Claude's old fox on navy.
  expect(ANIMALS.lion.tile).toBe("navy");
  expect(ANIMALS.frog.tile).toBe("navy");
  for (let i = 0; i < 400; i++) {
    const l = hashedLook(`bot${i}`);
    expect(l.tile).not.toBe("cream");
    expect(`${l.animal}/${l.tile}`).not.toBe("fox/navy");
  }
});

test("Codex: an owl on mint by default, its own name kept like Claude's", async () => {
  const { CODEX_LOOK, botName, cleanBotName } = await import("./avatarLook");
  expect(defaultAvatar("codex")).toEqual({ animal: "owl", tile: "mint" });
  expect(CODEX_LOOK).toEqual({ animal: "owl", tile: "mint" });
  for (const l of Object.values(TEAMMATE_LOOKS)) expect(l).not.toEqual(CODEX_LOOK);
  for (let i = 0; i < 2000; i++) expect(hashedLook(`helper${i}`)).not.toEqual(CODEX_LOOK);
  expect(botName({ codex: { name: "Hoot" } }, "codex")).toBe("Hoot");
  expect(botName({ codex: { name: "codex" } }, "codex")).toBe("Codex");
  expect(botName({}, "codex")).toBe("Codex");
  expect(cleanBotName(" CODEX ", "codex")).toBe("");
  expect(cleanBotName("Claude", "codex")).toBe("Claude");
  expect(avatarFor("codex", { codex: { tile: "sky" } })).toEqual({ animal: "owl", tile: "sky" });
});

test("Gemini and Grok: their own looks (rabbit on navy, cat on coral) and names, never a teammate's or a hashed look", async () => {
  const { AI_LOOKS, botName, BOT_NAMES } = await import("./avatarLook");
  const { PROVIDERS } = await import("../../lib/models");
  expect(defaultAvatar("gemini")).toEqual({ animal: "rabbit", tile: "navy" });
  expect(defaultAvatar("grok")).toEqual({ animal: "cat", tile: "coral" });
  // Every AI the page knows has a bot name and look, and no two AIs share a look.
  for (const id of PROVIDERS) expect(BOT_NAMES[id]).toBeTruthy();
  const looks = PROVIDERS.map((id) => `${AI_LOOKS[id].animal}/${AI_LOOKS[id].tile}`);
  expect(new Set(looks).size).toBe(looks.length);
  for (const l of [AI_LOOKS.gemini, AI_LOOKS.grok]) {
    for (const t of Object.values(TEAMMATE_LOOKS)) expect(t).not.toEqual(l);
    for (let i = 0; i < 2000; i++) expect(hashedLook(`helper${i}`)).not.toEqual(l);
  }
  expect(botName({}, "gemini")).toBe("Gemini");
  expect(botName({ grok: { name: "Kit" } }, "grok")).toBe("Kit");
  expect(avatarFor("grok", { grok: { tile: "navy" } })).toEqual({ animal: "cat", tile: "navy" });
});

test("the AI badge is about 42% of the face, 12 to 40 px", () => {
  expect(aiBadgeSize(22)).toBe(12);
  expect(aiBadgeSize(36)).toBe(15);
  expect(aiBadgeSize(44)).toBe(18);
  expect(aiBadgeSize(88)).toBe(37);
  expect(aiBadgeSize(120)).toBe(40);
});

test("the animals the AIs wear follow the user's edits", () => {
  expect([...aiAnimals({}).entries()]).toEqual([["fox", ["claude"]], ["owl", ["codex"]], ["rabbit", ["gemini"]], ["cat", ["grok"]]]);
  const m = aiAnimals({ codex: { animal: "fox" }, grok: { animal: "dog", tile: "sky" } });
  expect(m.get("fox")).toEqual(["claude", "codex"]);
  expect(m.get("owl")).toBeUndefined();
  expect(m.get("dog")).toEqual(["grok"]);
});

test("the look sheet's mark names who uses an animal", () => {
  expect(usedByText([])).toBe("");
  expect(usedByText(["Codex"])).toBe("Codex uses this");
  expect(usedByText(["Claude", "Codex"])).toBe("Claude and Codex use this");
  expect(usedByText(["Claude", "Codex", "Kit"])).toBe("Claude, Codex and Kit use this");
});

test("a gallery teammate's look avoids the animals the AIs wear, and a saved one is kept", () => {
  const worn = new Set(aiAnimals({}).keys());
  // reviewer's panda is free: it stays. With Codex a panda, the next free animal on the same tile.
  expect(galleryLook("reviewer", {})).toEqual({ animal: "panda", tile: "violet" });
  expect(galleryLook("reviewer", { codex: { animal: "panda" } })).toEqual({ animal: "owl", tile: "violet" });
  // designer's rabbit (Gemini's) moves on too; security's tiger is free and stays.
  expect(galleryLook("designer", {})).toEqual({ animal: "koala", tile: "coral" });
  expect(galleryLook("security", {})).toEqual(TEAMMATE_LOOKS.security);
  for (const name of [...Object.keys(TEAMMATE_LOOKS), "garden-planner", "copywriter", "qa-2"]) expect(worn.has(galleryLook(name, {}).animal)).toBe(false);
  // The AIs' current looks count: Codex now a tiger, so security moves.
  expect(galleryLook("security", { codex: { animal: "tiger" } }).animal).toBe("panda");
  expect(galleryLook("reviewer", { codex: { animal: "tiger" } })).toEqual(TEAMMATE_LOOKS.reviewer);
  // Once saved, never changed by itself, even when an AI wears it later.
  expect(galleryLook("reviewer", { reviewer: { animal: "bear", tile: "violet" }, claude: { animal: "bear" } })).toEqual({ animal: "bear", tile: "violet" });
  // A saved tile alone is kept under the moved animal.
  expect(galleryLook("reviewer", { reviewer: { tile: "sand" }, codex: { animal: "panda" } })).toEqual({ animal: "owl", tile: "sand" });
});

test("@reviewer is a panda by default, not Codex's owl; a face the user picked never changes", () => {
  expect(defaultAvatar("reviewer").animal).toBe("panda");
  expect(defaultAvatar("reviewer-2").animal).toBe("panda");
  for (const l of Object.values(AI_LOOKS)) expect(defaultAvatar("reviewer").animal).not.toBe(l.animal);
  expect(avatarFor("reviewer", { reviewer: { animal: "owl", tile: "violet" } })).toEqual({ animal: "owl", tile: "violet" });
});

describe("lookLeftBehind", () => {
  test("a deleted teammate's saved look goes with it", () => {
    const saved = { designer: { animal: "lion" as const, tile: "sand" as const } };
    expect(lookLeftBehind("designer", [{ name: "main" }], saved)).toBe(true);
  });
  test("a name another teammate still uses, an AI's look, @main or nothing saved keep theirs", () => {
    const saved = { designer: { animal: "lion" as const, tile: "sand" as const }, codex: { animal: "owl" as const }, main: { animal: "dog" as const } };
    expect(lookLeftBehind("designer", [{ name: "designer" }], saved)).toBe(false);
    expect(lookLeftBehind("codex", [], saved)).toBe(false);
    expect(lookLeftBehind("main", [], saved)).toBe(false);
    expect(lookLeftBehind("qa", [], saved)).toBe(false);
  });
});
