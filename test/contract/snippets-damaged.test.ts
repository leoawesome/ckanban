// Outside-in contract: a snippets.json the board can't read is never lost. A save copies it beside itself first, an
// edit or delete changes nothing, and a save is refused when no copy can be made. See contracts/data-files.md.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDaemon, type Daemon } from "./daemon";

let d: Daemon;
let file: string;
const DAMAGED = '[{"id": "a", "name": "an-old-one", "text": "Keep me", "scope": "global"}, ';
const post = (name: string) => d.api("POST", "/api/snippets", { name, text: "New steps", scope: "global" });
const copies = () => readdirSync(d.home).filter((f) => f.startsWith("snippets.unreadable-"));
const read = (f: string) => readFileSync(join(d.home, f), "utf8");

beforeEach(async () => {
  d = await startDaemon();
  file = join(d.home, "snippets.json");
});
afterEach(async () => {
  if (existsSync(d.home)) chmodSync(d.home, 0o755);
  if (existsSync(file)) chmodSync(file, 0o644);
  await d.stop();
}, 30_000);

test("a new snippet keeps a copy of a list that can't be read", async () => {
  await d.api("GET", "/api/snippets"); // the starters are in
  for (const damaged of [DAMAGED, '{"snippets": []}', ""]) {
    writeFileSync(file, damaged);
    const before = copies();
    expect((await post("")).status).toBe(400); // nothing written, so no copy
    expect(copies()).toEqual(before);
    expect((await post("fresh")).status).toBe(201);
    const made = copies().filter((c) => !before.includes(c));
    expect(made).toHaveLength(1);
    expect(read(made[0]!)).toBe(damaged);
    expect(JSON.parse(read("snippets.json"))).toMatchObject([{ name: "fresh" }]);
  }
  // Readable again: no more copies.
  expect((await post("second")).status).toBe(201);
  expect(copies()).toHaveLength(3);
}, 60_000);

test("an edit, a delete, a board's removal and the starters leave a list that can't be read alone", async () => {
  const root = mkdtempSync(join(tmpdir(), "ck-snippets-"));
  try {
    expect((await d.api("POST", "/api/profiles", { name: "Gone", path: root, slug: "gone" })).status).toBe(201);
    writeFileSync(file, DAMAGED);
    // The first list on a new data folder adds the starters.
    expect((await d.api("GET", "/api/snippets")).data).toEqual([]);
    for (const r of [await d.api("PATCH", "/api/snippets/a", { text: "x" }), await d.api("DELETE", "/api/snippets/a")]) {
      expect(r.status).toBe(500);
      expect(r.data.error).toContain("Nothing was changed: the snippets file can't be read");
    }
    expect((await d.api("DELETE", "/api/profiles/gone")).status).toBe(204);
    expect(read("snippets.json")).toBe(DAMAGED);
    expect(copies()).toEqual([]);
    // Repaired by hand: everything is back, and the starters come now.
    writeFileSync(file, DAMAGED.replace(/, $/, "]"));
    const names = (await d.api("GET", "/api/snippets")).data.map((s: any) => s.name);
    expect(names).toContain("an-old-one");
    expect(names).toContain("land-it");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);

test("a save is refused when the list can't be opened or copied", async () => {
  await d.api("GET", "/api/snippets");
  writeFileSync(file, DAMAGED);
  const refused = async () => {
    const r = await post("fresh");
    expect(r.status).toBe(500);
    expect(r.data.error).toContain("Nothing was changed: the snippets file can't be read");
  };
  chmodSync(file, 0o000);
  await refused();
  chmodSync(file, 0o644);
  chmodSync(d.home, 0o555); // no copy can be made beside it
  await refused();
  chmodSync(d.home, 0o755);
  expect(read("snippets.json")).toBe(DAMAGED);
  expect(copies()).toEqual([]);
}, 60_000);
