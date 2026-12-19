// Outside-in contract: undoing a run in a folder without version history (contracts/api.md, "Undo a run"). Before a
// run that edits the plain project folder in place the board saves a quick copy next to it
// (`<parent>/.ckanban-snapshots/<board>/`); afterwards GET .../run-undo lists what the run added, changed or deleted,
// POST .../run-undo/:id/undo puts the folder back (files changed since stay and are named), .../redo brings the run
// back once, and only the last 10 runs per folder can be undone. A folder with commits gets none of it.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type Daemon } from "./daemon";
import { startAgentDaemon as startDaemon } from "./huddle-bots";
import { phone, writeRemoteJson } from "./phone";
import { running, Scripts, scriptDir, settled, sh, type Step } from "./runs";

let d: Daemon;
let s: Scripts;
let root: string;
let many: string;
let git: string;
const SLUG = "undo";

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "ck-contract-undo-"));
  s = new Scripts(scriptDir(root));
  many = join(root, "many", "project");
  mkdirSync(many, { recursive: true });
  git = join(root, "hist", "project");
  mkdirSync(git, { recursive: true });
  writeFileSync(join(git, "README.md"), "# history\n");
  sh(["git", "init", "-q", "-b", "main"], git);
  sh(["git", "-c", "user.name=C", "-c", "user.email=c@example.com", "add", "-A"], git);
  sh(["git", "-c", "user.name=C", "-c", "user.email=c@example.com", "commit", "-q", "-m", "first"], git);
  d = await startDaemon({ env: { FAKE_SCRIPT_DIR: s.dir } });
  writeRemoteJson(d.home, true);
  expect((await d.api("POST", "/api/profiles", { name: "Undo", path: d.project })).status).toBe(201);
  expect((await d.api("POST", "/api/profiles", { name: "Many", path: many })).status).toBe(201);
  expect((await d.api("POST", "/api/profiles", { name: "Hist", path: git })).status).toBe(201);
}, 60_000);

afterAll(async () => {
  await d?.stop();
  rmSync(root, { recursive: true, force: true });
}, 30_000);

const T = (slug: string) => `/api/profiles/${slug}/tickets`;

/** Every file of the folder with its text (the board's own and package folders left out). */
function tree(dir: string, rel = ""): Record<string, string> {
  const out: Record<string, string> = {};
  for (const e of readdirSync(join(dir, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.name.startsWith(".ckanban") || e.name === "node_modules" || e.name === ".git") continue;
    if (e.isDirectory()) Object.assign(out, tree(dir, r));
    else out[r] = readFileSync(join(dir, r), "utf8");
  }
  return out;
}

async function runTicket(slug: string, name: string, steps: Step[]): Promise<string> {
  const tag = s.set(name, steps);
  const r = await d.api("POST", T(slug), { title: name, body: `Do it. ${tag}`, status: "ready", mode: "auto" });
  expect(r.status).toBe(201);
  await settled(d, slug, r.data.id, (v) => v.status === "review" && !v.running);
  return r.data.id;
}

const runsOf = async (slug: string, id: string) => {
  const r = await d.api("GET", `${T(slug)}/${id}/run-undo`);
  expect(r.status).toBe(200);
  return r.data.runs as any[];
};

describe("undo a run in a plain folder", () => {
  let id: string;
  let before: Record<string, string>;
  let after: Record<string, string>;

  test("a run that edits 3 files and adds 1 lists 4 files", async () => {
    for (const f of ["a.txt", "b.txt", "c.txt"]) writeFileSync(join(d.project, f), `${f} before\n`);
    mkdirSync(join(d.project, "node_modules/pkg"), { recursive: true });
    writeFileSync(join(d.project, "node_modules/pkg/i.js"), "x\n");
    before = tree(d.project);
    id = await runTicket(SLUG, "edit4", [{ files: { "a.txt": "a after\n", "b.txt": "b after\n", "c.txt": "c after\n", "img/new.txt": "new\n" }, summary: "Edited." }]);
    after = tree(d.project);
    const runs = await runsOf(SLUG, id);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ run: 1, state: "ready", count: 4, overlapped: false });
    expect(runs[0].files).toEqual([
      { path: "a.txt", change: "changed" },
      { path: "b.txt", change: "changed" },
      { path: "c.txt", change: "changed" },
      { path: "img/new.txt", change: "added" },
    ]);
    expect(typeof runs[0].durationMs).toBe("number");
    // The copy sits next to the project folder, without the packages.
    const snap = join(dirname(d.project), ".ckanban-snapshots", SLUG, runs[0].id);
    expect(existsSync(join(snap, ".ckanban-run-undo.json"))).toBe(true);
    expect(existsSync(join(snap, "before", "node_modules"))).toBe(false);
  }, 60_000);

  test("a run can only be undone by the user", async () => {
    const [r] = await runsOf(SLUG, id);
    // A program on this Mac without the browser check (a run that leaves its header out) is refused too.
    expect((await d.api("POST", `${T(SLUG)}/${id}/run-undo/${r.id}/undo`, {})).status).toBe(403);
    const res = await fetch(`${d.url}${T(SLUG)}/${id}/run-undo/${r.id}/undo`, { method: "POST", headers: { "content-type": "application/json", "x-ckanban-run": `${SLUG}/${id}` }, body: "{}" });
    expect(res.status).toBe(403);
    expect(tree(d.project)).toEqual(after);
  });

  test("undo puts the folder back byte for byte, redo brings the run back once", async () => {
    const [r] = await runsOf(SLUG, id);
    const u = await phone(d, "POST", `${T(SLUG)}/${id}/run-undo/${r.id}/undo`, {});
    expect(u.status).toBe(200);
    expect(u.data.kept).toEqual([]);
    expect(u.data.done).toHaveLength(4);
    expect(tree(d.project)).toEqual(before);
    expect(existsSync(join(d.project, "img"))).toBe(false);
    expect((await runsOf(SLUG, id))[0]).toMatchObject({ state: "undone", kept: [] });
    expect((await phone(d, "POST", `${T(SLUG)}/${id}/run-undo/${r.id}/undo`, {})).status).toBe(409);

    const re = await phone(d, "POST", `${T(SLUG)}/${id}/run-undo/${r.id}/redo`, {});
    expect(re.status).toBe(200);
    expect(tree(d.project)).toEqual(after);
    expect((await runsOf(SLUG, id))[0].state).toBe("redone");
    expect((await phone(d, "POST", `${T(SLUG)}/${id}/run-undo/${r.id}/redo`, {})).status).toBe(409);
  }, 30_000);

  test("a file edited by hand after the run stays as it is and is named", async () => {
    const t2 = await runTicket(SLUG, "edit2", [{ files: { "a.txt": "a second\n", "b.txt": "b second\n" } }]);
    writeFileSync(join(d.project, "b.txt"), "my own edit\n");
    const [r] = await runsOf(SLUG, t2);
    const u = await phone(d, "POST", `${T(SLUG)}/${t2}/run-undo/${r.id}/undo`, {});
    expect(u.status).toBe(200);
    expect(u.data.done).toEqual(["a.txt"]);
    expect(u.data.kept).toEqual([{ path: "b.txt", why: expect.stringContaining("changed again after this run") }]);
    expect(readFileSync(join(d.project, "a.txt"), "utf8")).toBe("a after\n");
    expect(readFileSync(join(d.project, "b.txt"), "utf8")).toBe("my own edit\n");
    expect((await runsOf(SLUG, t2))[0].kept).toHaveLength(1);
  }, 60_000);

  test("undo waits while a run is editing the folder", async () => {
    const [r] = await runsOf(SLUG, id);
    const gate = s.gate("slow");
    const tag = s.set("slow", [{ files: { "slow.txt": "s\n" }, waitFile: gate.file }]);
    const t = await d.api("POST", T(SLUG), { title: "slow", body: `Do it. ${tag}`, status: "ready", mode: "auto" });
    await running(d, SLUG, t.data.id);
    const u = await phone(d, "POST", `${T(SLUG)}/${id}/run-undo/${r.id}/undo`, {});
    expect(u.status).toBe(409);
    gate.release();
    await settled(d, SLUG, t.data.id, (v) => v.status === "review" && !v.running);
  }, 60_000);
});

describe("old runs", () => {
  test("the eleventh run's copy removes the oldest, which then can't be undone", async () => {
    const ids: string[] = [];
    for (let i = 1; i <= 11; i++) ids.push(await runTicket("many", `many${i}`, [{ files: { [`f${i}.txt`]: `${i}\n` } }]));
    const first = (await runsOf("many", ids[0]))[0];
    expect(first.state).toBe("expired");
    expect((await phone(d, "POST", `${T("many")}/${ids[0]}/run-undo/${first.id}/undo`, {})).status).toBe(410);
    expect((await runsOf("many", ids[1]))[0].state).toBe("ready");
    const kept = readdirSync(join(dirname(many), ".ckanban-snapshots", "many")).filter((n) => !n.startsWith("."));
    expect(kept).toHaveLength(10);
  }, 240_000);
});

describe("a folder with version history", () => {
  test("its runs take no copies and show no undo", async () => {
    const id = await runTicket("hist", "hist1", [{ files: { "x.txt": "x\n" } }]);
    expect(await runsOf("hist", id)).toEqual([]);
    expect(existsSync(join(dirname(git), ".ckanban-snapshots"))).toBe(false);
  }, 60_000);
});
