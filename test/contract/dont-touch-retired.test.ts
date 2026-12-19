// Outside-in contract: the "Don't touch" list was removed, and its fields `dontTouch` / `dontTouchCheck` are retired.
// A POST or PATCH that still sends `dontTouch` succeeds and the field is ignored; an old ticket file that holds both
// fields loads and runs, and the run neither reads nor rewrites them. See contracts/api.md (Tickets, retired fields)
// and contracts/data-files.md (ticket front matter).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import YAML from "yaml";
import { type Daemon } from "./daemon";
import { startAgentDaemon as startDaemon } from "./huddle-bots";
import { parseTicketFile } from "./files";
import { Scripts, scriptDir, settled } from "./runs";

let d: Daemon;
let s: Scripts;
let root: string;
const SLUG = "retired";
const OLD_CHECK = { at: "2026-12-01T10:00:00.000Z", crossed: [{ file: "src/a.ts", line: "src/" }], moreCrossed: 0, changed: 1, from: "edits" };

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "ck-contract-retired-"));
  s = new Scripts(scriptDir(root));
  d = await startDaemon({ env: { FAKE_SCRIPT_DIR: s.dir } });
  expect((await d.api("POST", "/api/profiles", { name: "Retired", path: d.project })).status).toBe(201);
}, 60_000);

afterAll(async () => {
  await d?.stop();
  rmSync(root, { recursive: true, force: true });
}, 30_000);

const T = `/api/profiles/${SLUG}/tickets`;
const file = (id: string) => join(d.home, "profiles", SLUG, "tickets", id, "ticket.md");
const meta = (id: string) => parseTicketFile(readFileSync(file(id), "utf8")).meta;

describe("retired don't-touch fields", () => {
  test("POST and PATCH that still send dontTouch, of any type, succeed and save nothing", async () => {
    for (const dontTouch of [["src/"], "src/\nKeep it small", null, 3, { a: 1 }]) {
      const r = await d.api("POST", T, { title: "Sends a list", dontTouch });
      expect(r.status).toBe(201);
      expect(r.data).not.toHaveProperty("dontTouch");
      expect(meta(r.data.id)).not.toHaveProperty("dontTouch");
      const p = await d.api("PATCH", `${T}/${r.data.id}`, { dontTouch, title: "Still saved" });
      expect(p.status).toBe(200);
      expect(p.data.title).toBe("Still saved");
      expect(meta(r.data.id)).not.toHaveProperty("dontTouch");
    }
  });

  test("an old ticket file with dontTouch and dontTouchCheck loads and runs; the fields are left as they were", async () => {
    const tag = s.set("oldfile", [{ writes: { "src/a.ts": "changed\n" } }] as any);
    const r = await d.api("POST", T, { title: "Old ticket", body: `x ${tag}`, status: "backlog" });
    expect(r.status).toBe(201);
    const id = r.data.id;
    // Write the fields into the file as an older board did.
    const { meta: m, body } = parseTicketFile(readFileSync(file(id), "utf8"));
    writeFileSync(file(id), `---\n${YAML.stringify({ ...m, dontTouch: ["src/", "No new helper files"], dontTouchCheck: OLD_CHECK })}---\n${body}`);
    const got = await d.api("GET", `${T}/${id}`);
    expect(got.status).toBe(200);
    expect(got.data.title).toBe("Old ticket");
    expect((await d.api("PATCH", `${T}/${id}`, { status: "ready" })).status).toBe(200);
    const v = await settled(d, SLUG, id, (x) => x.status === "review" && !x.running);
    expect(v.error ?? null).toBeNull();
    expect(s.runs("oldfile")[0].prompt ?? "").not.toContain("Don't touch");
    // Never migrated or re-checked: the run's end leaves both fields as the file had them.
    expect(meta(id).dontTouch).toEqual(["src/", "No new helper files"]);
    expect(meta(id).dontTouchCheck).toEqual(OLD_CHECK);
  }, 90_000);
});
