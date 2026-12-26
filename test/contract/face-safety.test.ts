import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync, symlinkSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { startDaemon, until } from "./daemon";
import { phone, writeRemoteJson } from "./phone";

const url = "/api/floating-ais?profile=red";
const face = "/api/avatars/" + "a".repeat(32) + "?faces=2";
const copy = { animal: "fox", tile: "cream", expectedFace: null, origin: "claude", expectedSource: null };

for (const file of ["avatars", "floating-ais"]) {
  test(file + " refuses damaged data without replacing it", async () => {
    const d = await startDaemon();
    try {
      await until(() => existsSync(join(d.home, "bots-v1/active/index.json")), 30000, "fresh registry");
      writeRemoteJson(d.home, true);
      const path = join(d.home, file + ".json");
      const write = () => file === "avatars" ? d.api("PUT", face, copy) : phone(d, "PUT", url, { expected: [], on: [] });
      const invalid = file === "avatars" ? ['{"you":{"animal":"unknown"}}', '{"you":null}', '{"you":{"tile":42}}']
        : ['{}', '{"off":[],"order":[false]}', '{"off":null,"order":[]}', '{"off":[],"order":["a","a"]}'];
      for (const bytes of ["{", "[]", "null", ...invalid, Buffer.from([255])]) {
        writeFileSync(path, bytes);
        expect((await write()).status).toBe(500);
        expect(readFileSync(path)).toEqual(Buffer.from(bytes));
        expect((await d.api("GET", file === "avatars" ? "/api/avatars" : url)).status).toBe(500);
      }
      unlinkSync(path);
      symlinkSync(path + ".missing", path);
      expect((await write()).status).toBe(500);
    } finally { await d.stop(); }
  }, 60000);
}

test("a changed historic source cannot pin a stale default", async () => {
  const d = await startDaemon();
  try {
    const path = join(d.home, "avatars.json");
    const bytes = '{"claude":{"tile":"sky"}}';
    writeFileSync(path, bytes);
    expect((await d.api("PUT", face, copy)).status).toBe(409);
    expect(readFileSync(path, "utf8")).toBe(bytes);
    expect((await d.api("PUT", face, { ...copy, tile: "sky", expectedSource: { tile: "sky" } })).status).toBe(200);
  } finally { await d.stop(); }
}, 60000);

test("two windows cannot undo order, hide-all or unseen additions", async () => {
  const d = await startDaemon();
  try {
    await until(() => existsSync(join(d.home, "bots-v1/active/index.json")), 30000, "fresh registry");
    writeRemoteJson(d.home, true);
    expect((await d.api("POST", "/api/profiles", { name: "red", path: d.project })).status).toBe(201);
    const team = "/api/profiles/red/teammates";
    const a = "teammate:" + (await d.api("POST", team + "/first", { ai: "claude", name: "Editor" })).data.default;
    const list = async () => (await d.api("GET", url)).data.ais.map((r: any) => [r.id, r.floating]);
    const before = await list();
    const b = "teammate:" + (await d.api("POST", team + "/create", { name: "reviewer", provider: "claude", scope: "global" })).data.teammate.name;
    const save = async (expected: unknown, order: string[], on: string[]) => (await phone(d, "PUT", url, { expected, order, on })).status;
    expect(await save(before, [a], [a])).toBe(409);
    const both = await list();
    expect(both).toContainEqual([b, false]);
    const reversed = both.map(([id]: string[]) => id).reverse();
    expect(await save(both, reversed, [])).toBe(200);
    const bytes = () => readFileSync(join(d.home, "floating-ais.json"), "utf8");
    const hidden = bytes();
    expect(await save(both, [a, b], [a])).toBe(409);
    expect(bytes()).toBe(hidden);
    expect((await phone(d, "PUT", url, { on: [a], order: [a, b] })).status).toBe(409);
    const off = await list();
    expect(off).toEqual(reversed.map((id: string) => [id, false]));
    expect((await Promise.all([save(off, reversed, [a]), save(off, reversed, [b])])).sort()).toEqual([200, 409]);
    const snapshot = await list();
    const [created, status] = await Promise.all([
      d.api("POST", team + "/create", { name: "third", provider: "codex", scope: "global" }),
      save(snapshot, reversed, []),
    ]);
    expect([200, 409]).toContain(status);
    expect(await list()).toContainEqual(["teammate:" + created.data.teammate.name, false]);
  } finally { await d.stop(); }
}, 60000);
