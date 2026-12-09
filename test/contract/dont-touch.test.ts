// Outside-in contract: the ticket's "Don't touch" list (`dontTouch`) and its check at a run's end (`dontTouchCheck`).
// The list is saved on create and PATCH, goes into the run's prompt, and the files the run changed are compared with
// its file and folder lines: on a board with version history (the ticket's copy) and on a plain folder (the run's edit
// calls). See contracts/api.md (Tickets, `dontTouch`) and contracts/data-files.md (ticket front matter).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon, startDaemon } from "./daemon";
import { parseTicketFile } from "./files";
import { Scripts, scriptDir, settled, sh } from "./runs";

let d: Daemon;
let s: Scripts;
let root: string;
const GIT = "fence";
const PLAIN = "fence-plain";
const LIST = ["src/core/", "No new helper files"];

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "ck-contract-fence-"));
  s = new Scripts(scriptDir(root));
  d = await startDaemon({
    env: { FAKE_SCRIPT_DIR: s.dir },
    before: ({ project }) => {
      sh(["git", "init", "-q", "-b", "main"], project);
      sh(["git", "config", "user.name", "Contract"], project);
      sh(["git", "config", "user.email", "contract@example.com"], project);
      mkdirSync(join(project, "src", "core"), { recursive: true });
      writeFileSync(join(project, "src", "core", "a.ts"), "one\n");
      sh(["git", "add", "-A"], project);
      sh(["git", "commit", "-qm", "start"], project);
    },
  });
  expect((await d.api("POST", "/api/profiles", { name: "Fence", path: d.project })).status).toBe(201);
  const plain = join(root, "plain");
  mkdirSync(join(plain, "src", "core"), { recursive: true });
  writeFileSync(join(plain, "src", "core", "a.ts"), "one\n");
  expect((await d.api("POST", "/api/profiles", { name: "Fence plain", path: plain })).status).toBe(201);
}, 60_000);

afterAll(async () => {
  await d?.stop();
  rmSync(root, { recursive: true, force: true });
}, 30_000);

const T = (slug: string) => `/api/profiles/${slug}/tickets`;
const meta = (slug: string, id: string) =>
  parseTicketFile(readFileSync(join(d.home, "profiles", slug, "tickets", id, "ticket.md"), "utf8")).meta;

async function run(slug: string, title: string, script: string, steps: object[], dontTouch?: string[]): Promise<any> {
  const tag = s.set(script, steps as any);
  const r = await d.api("POST", T(slug), { title, body: `x ${tag}`, status: "ready", mode: "auto", ...(dontTouch ? { dontTouch } : {}) });
  expect(r.status).toBe(201);
  // The check is saved as the run ends; a ticket without a list gets none.
  return settled(d, slug, r.data.id, (x) => x.status === "review" && !x.running && (!dontTouch || !!x.dontTouchCheck));
}

describe("don't-touch list", () => {
  test("saved on create and PATCH: trimmed lines, a text split into lines, empty clears it, a bad type is 400", async () => {
    const r = await d.api("POST", T(GIT), { title: "List only", dontTouch: ["  src/core/ ", "", "No new helper files"] });
    expect(r.status).toBe(201);
    expect(r.data.dontTouch).toEqual(LIST);
    expect(meta(GIT, r.data.id).dontTouch).toEqual(LIST);
    const p = await d.api("PATCH", `${T(GIT)}/${r.data.id}`, { dontTouch: "web/\n\n  Keep it small  " });
    expect(p.status).toBe(200);
    expect(p.data.dontTouch).toEqual(["web/", "Keep it small"]);
    expect((await d.api("PATCH", `${T(GIT)}/${r.data.id}`, { dontTouch: [] })).data.dontTouch).toBeNull();
    expect((await d.api("PATCH", `${T(GIT)}/${r.data.id}`, { dontTouch: 3 })).status).toBe(400);
    expect((await d.api("POST", T(GIT), { title: "Bad", dontTouch: { a: 1 } })).status).toBe(400);
    // No list: the field is left out of the file.
    const none = await d.api("POST", T(GIT), { title: "No list" });
    expect(meta(GIT, none.data.id)).not.toHaveProperty("dontTouch");
  });

  test("a run that changes a listed folder's file is flagged; the prompt holds every line", async () => {
    const v = await run(GIT, "Crosses", "cross", [
      { files: { "src/core/a.ts": "changed\n", "src/ui/b.ts": "new\n" }, sh: ["git add -A", "git commit -q -m work"] },
    ], LIST);
    expect(v.dontTouchCheck).toMatchObject({ crossed: [{ file: "src/core/a.ts", line: "src/core/" }], moreCrossed: 0, changed: 2, from: "changes" });
    expect(typeof v.dontTouchCheck.at).toBe("string");
    expect(meta(GIT, v.id).dontTouchCheck.crossed).toEqual([{ file: "src/core/a.ts", line: "src/core/" }]);
    const prompt = s.runs("cross")[0].prompt ?? "";
    expect(prompt).toContain("# Don't touch");
    expect(prompt).toContain("`src/core/`");
    expect(prompt).toContain("- No new helper files");
  }, 90_000);

  test("a plain folder without version history gives the same flag, from the run's edits", async () => {
    const v = await run(PLAIN, "Crosses in place", "crossplain", [{ writes: { "src/core/a.ts": "changed\n", "src/ui/b.ts": "new\n" } }], LIST);
    expect(v.dontTouchCheck).toMatchObject({ crossed: [{ file: "src/core/a.ts", line: "src/core/" }], from: "edits" });
  }, 90_000);

  test("a run that stays inside has an empty crossed list; a ticket with no list gets no check", async () => {
    const inside = await run(GIT, "Stays inside", "inside", [{ files: { "src/ui/c.ts": "new\n" }, sh: ["git add -A", "git commit -q -m work"] }], LIST);
    expect(inside.dontTouchCheck).toMatchObject({ crossed: [], moreCrossed: 0, changed: 1 });
    const none = await run(GIT, "No list run", "nolist", [{ files: { "src/core/a.ts": "x\n" }, sh: ["git add -A", "git commit -q -m work"] }]);
    expect(none.dontTouchCheck ?? null).toBeNull();
    expect(s.runs("nolist")[0].prompt ?? "").not.toContain("# Don't touch");
  }, 90_000);

  test("files changed outside the run's own edits are noted, lockfiles left out; a matching run gets none", async () => {
    const v = await run(GIT, "Outside edits", "outside", [
      { writes: { "src/ui/own.ts": "mine\n" }, files: { "src/ui/script.ts": "by a command\n", "bun.lock": "lock\n" }, sh: ["git add -A", "git commit -q -m work"] },
    ]);
    const s2 = await settled(d, GIT, v.id, (x) => x.editCheck !== undefined && x.editCheck !== null);
    // The fake CLI also names src/app.ts in an Edit call that changes nothing: an edit with no change left.
    expect(s2.editCheck).toMatchObject({ outside: ["src/ui/script.ts"], moreOutside: 0, unchanged: ["src/app.ts"], moreUnchanged: 0 });
    expect(typeof s2.editCheck.at).toBe("string");
    expect(meta(GIT, v.id).editCheck.outside).toEqual(["src/ui/script.ts"]);
    const own = await run(GIT, "Own edits only", "ownonly", [{ writes: { "src/ui/only.ts": "mine\n", "src/app.ts": "edited\n" }, sh: ["git add -A", "git commit -q -m work"] }]);
    expect(own.editCheck ?? null).toBeNull();
    // A folder without version history has nothing to compare against.
    const plain = await run(PLAIN, "Plain outside", "plainout", [{ writes: { "x.ts": "a\n" }, files: { "y.ts": "b\n" } }]);
    expect(plain.editCheck ?? null).toBeNull();
  }, 90_000);
});
