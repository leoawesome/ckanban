// Outside-in contract: each bot's saved avatar (contracts/api.md "Avatars", schemas/avatars.schema.json). A look is a
// 3D animal and a tile colour; the old cartoon parts and anything else are dropped; Claude's display name stays on
// its entry through every save. The file isn't rewritten until the user saves.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Daemon } from "./daemon";
import { startLegacyDaemon } from "./legacy-team";

const OLD = {
  qa: { face: "cat", color: "#aabbcc", hat: "crown", accessory: "none", eyes: "big" },
  claude: { face: "robot", color: "#336699", background: "stars", name: "Clawd" },
};
const OLD_TEXT = JSON.stringify(OLD, null, 2) + "\n";

let d: Daemon;
const file = () => join(d.home, "avatars.json");
const saved = () => JSON.parse(readFileSync(file(), "utf8"));

beforeAll(async () => {
  d = await startLegacyDaemon({ before: ({ home }) => writeFileSync(join(home, "avatars.json"), OLD_TEXT) });
}, 60_000);

afterAll(async () => {
  await d?.stop();
}, 30_000);

describe("avatars: an animal and a tile per bot", () => {
  test("an old cartoon file reads back as only Claude's name, and stays untouched until a save", async () => {
    const r = await d.api("GET", "/api/avatars");
    expect(r.status).toBe(200);
    expect(r.data).toEqual({ claude: { name: "Clawd" } });
    expect(readFileSync(file(), "utf8")).toBe(OLD_TEXT);
  });

  test("a PUT keeps only a known animal and tile; unknown fields, cartoon parts and Claude's name from the body are dropped", async () => {
    const r = await d.api("PUT", "/api/avatars/qa", { animal: "fox", tile: "teal", face: "cat", color: "#aabbcc", extra: 1, name: "Q" });
    expect(r.status).toBe(200);
    expect(r.data).toEqual({ claude: { name: "Clawd" }, qa: { animal: "fox", tile: "teal" } });
    // The save writes the clean set: Claude's old cartoon parts are gone from the file too.
    expect(saved()).toEqual({ qa: { animal: "fox", tile: "teal" }, claude: { name: "Clawd" } });
    expect(readFileSync(file(), "utf8")).toBe(JSON.stringify(saved(), null, 2) + "\n");
  });

  test("an unknown animal or tile is dropped; values must match exactly", async () => {
    let r = await d.api("PUT", "/api/avatars/dev", { animal: "unicorn", tile: "navy" });
    expect(r.status).toBe(200);
    expect(r.data.dev).toEqual({ tile: "navy" });
    r = await d.api("PUT", "/api/avatars/dev", { animal: "owl", tile: "gold" });
    expect(r.data.dev).toEqual({ animal: "owl" });
    r = await d.api("PUT", "/api/avatars/dev", { animal: "Owl", tile: " sky" });
    expect({ status: r.status, error: r.data.error }).toEqual({ status: 400, error: "nothing to save: pick a known animal or tile" });
    expect((await d.api("GET", "/api/avatars")).data.dev).toEqual({ animal: "owl" });
  });

  test("cream (Claude's default tile) saves like any other tile", async () => {
    const r = await d.api("PUT", "/api/avatars/dev", { animal: "fox", tile: "cream" });
    expect(r.status).toBe(200);
    expect(r.data.dev).toEqual({ animal: "fox", tile: "cream" });
    expect((await d.api("GET", "/api/avatars")).data.dev).toEqual({ animal: "fox", tile: "cream" });
  });

  test("a PUT with only a tile or only an animal works and replaces the look", async () => {
    let r = await d.api("PUT", "/api/avatars/you", { tile: "coral" });
    expect(r.status).toBe(200);
    expect(r.data.you).toEqual({ tile: "coral" });
    r = await d.api("PUT", "/api/avatars/you", { animal: "penguin" });
    expect(r.status).toBe(200);
    expect(r.data.you).toEqual({ animal: "penguin" });
  });

  test("a PUT with nothing valid is 400 and changes nothing", async () => {
    const before = readFileSync(file(), "utf8");
    for (const body of [{}, { face: "cat", color: "#aabbcc" }, { animal: 3, tile: ["sky"] }, "fox", null]) {
      const r = await d.api("PUT", "/api/avatars/qa", body);
      expect({ body, status: r.status, error: r.data?.error }).toEqual({ body, status: 400, error: "nothing to save: pick a known animal or tile" });
    }
    expect(readFileSync(file(), "utf8")).toBe(before);
  });

  test("Claude's name survives a PUT and a DELETE of its look and a save of another entry", async () => {
    let r = await d.api("PUT", "/api/avatars/claude", { animal: "owl", tile: "violet", name: "Other" });
    expect(r.data.claude).toEqual({ animal: "owl", tile: "violet", name: "Clawd" });
    r = await d.api("PUT", "/api/avatars/qa", { animal: "dog" });
    expect(r.data.claude).toEqual({ animal: "owl", tile: "violet", name: "Clawd" });
    r = await d.api("DELETE", "/api/avatars/claude");
    expect(r.status).toBe(200);
    expect(r.data.claude).toEqual({ name: "Clawd" });
    r = await d.api("PUT", "/api/avatars/claude/name", { name: "  Sparky " });
    expect(r.data.claude).toEqual({ name: "Sparky" });
    r = await d.api("DELETE", "/api/avatars/qa");
    expect(r.data.qa).toBeUndefined();
    expect(saved().claude).toEqual({ name: "Sparky" });
  });

  test("Codex has its own name, kept like Claude's; only Claude and Codex have one", async () => {
    let r = await d.api("PUT", "/api/avatars/codex/name", { name: " Hoot " });
    expect(r.data.codex).toEqual({ name: "Hoot" });
    r = await d.api("PUT", "/api/avatars/codex", { tile: "navy", name: "Other" });
    expect(r.data.codex).toEqual({ tile: "navy", name: "Hoot" });
    r = await d.api("DELETE", "/api/avatars/codex");
    expect(r.data.codex).toEqual({ name: "Hoot" });
    r = await d.api("PUT", "/api/avatars/codex/name", { name: "CODEX" });
    expect(r.data.codex).toBeUndefined();
    expect((await d.api("PUT", "/api/avatars/qa/name", { name: "Q" })).status).toBe(404);
    expect(saved().codex).toBeUndefined();
  });

  test("Gemini and Grok have their own names too", async () => {
    let r = await d.api("PUT", "/api/avatars/gemini/name", { name: "Twin" });
    expect(r.data.gemini).toEqual({ name: "Twin" });
    r = await d.api("PUT", "/api/avatars/grok/name", { name: "Kit" });
    expect(r.data.grok).toEqual({ name: "Kit" });
    r = await d.api("PUT", "/api/avatars/gemini/name", { name: "gemini" });
    expect(r.data.gemini).toBeUndefined();
    r = await d.api("PUT", "/api/avatars/grok/name", { name: "" });
    expect(r.data.grok).toBeUndefined();
  });

  test("runs can't change avatars; the name pattern and the 500 cap hold", async () => {
    expect((await d.api("PUT", "/api/avatars/qa", { animal: "cat" }, { "x-ckanban-huddle-agent": "1" })).status).toBe(403);
    for (const bad of ["Bad", "a_b", "-a", "a--b", "x".repeat(65)]) {
      const r = await d.api("PUT", `/api/avatars/${bad}`, { animal: "cat" });
      expect({ bad, status: r.status }).toEqual({ bad, status: 400 });
    }
    expect((await d.api("PUT", `/api/avatars/${"x".repeat(64)}`, { animal: "cat" })).status).toBe(200);
    const now = Object.keys((await d.api("GET", "/api/avatars")).data).length;
    for (let i = now; i < 500; i++) {
      const r = await d.api("PUT", `/api/avatars/bot-${i}`, { tile: "mint" });
      if (r.status !== 200) throw new Error(`bot-${i}: ${r.status} ${r.text}`);
    }
    const full = await d.api("PUT", "/api/avatars/one-more", { tile: "mint" });
    expect({ status: full.status, error: full.data.error }).toEqual({ status: 400, error: "at most 500 avatars can be saved" });
    // An entry already saved can still change at the cap.
    expect((await d.api("PUT", "/api/avatars/bot-499", { animal: "frog" })).status).toBe(200);
    expect(Object.keys(saved()).length).toBe(500);
  }, 60_000);
});
