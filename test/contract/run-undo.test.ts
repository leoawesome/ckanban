// Outside-in contract: undoing a run in a folder without version history (contracts/api.md, "Undo a run"). Before a
// run that edits the plain project folder in place the board saves a quick copy next to it
// (`<parent>/.ckanban-snapshots/<board>/`); afterwards GET .../run-undo lists what the run added, changed or deleted,
// POST .../run-undo/:id/undo puts the folder back (files changed since stay and are named), .../redo brings the run
// back once, and only the last 10 runs per folder can be undone. A folder with commits gets none of it. A task's work
// copied into the folder (merge-into-main) gets the same, on its main ticket and under the task's title.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type Daemon, until } from "./daemon";
import { startAgentDaemon as startDaemon } from "./huddle-bots";
import { phone, writeRemoteJson } from "./phone";
import { events, running, Scripts, scriptDir, settled, sh, type Step } from "./runs";

let d: Daemon;
let s: Scripts;
let root: string;
let many: string;
let git: string;
let fam: string;
let noroom: string;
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
  fam = join(root, "fam", "project");
  mkdirSync(fam, { recursive: true });
  noroom = join(root, "noroom", "project");
  mkdirSync(noroom, { recursive: true });
  d = await startDaemon({ env: { FAKE_SCRIPT_DIR: s.dir } });
  writeRemoteJson(d.home, true);
  expect((await d.api("POST", "/api/profiles", { name: "Undo", path: d.project })).status).toBe(201);
  expect((await d.api("POST", "/api/profiles", { name: "Many", path: many })).status).toBe(201);
  expect((await d.api("POST", "/api/profiles", { name: "Hist", path: git })).status).toBe(201);
  expect((await d.api("POST", "/api/profiles", { name: "Fam", path: fam })).status).toBe(201);
  expect((await d.api("POST", "/api/profiles", { name: "Noroom", path: noroom })).status).toBe(201);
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

describe("a task's work handed in to a plain folder", () => {
  /** A main ticket whose run makes one task per entry; each task writes its files once its gate opens, then hands in. */
  async function feature(slug: string, name: string, tasks: { title: string; step: Step }[]) {
    const gates = tasks.map((_, i) => s.gate(`${name}-${i}`));
    const calls = tasks.map(({ title, step }, i) => ({
      method: "POST", path: T(slug),
      body: { title, kind: "build", body: `## Objective\nDo it. ${s.set(`${name}-${i}`, [{ calls: [{ method: "POST", path: `${T(slug)}/{ticket}/merge-into-main`, waitFile: gates[i].file }], ...step }])}` },
    }));
    const r = await d.api("POST", T(slug), { title: name, body: `Plan it. ${s.set(name, [{ calls }])}`, status: "ready", mode: "auto" });
    expect(r.status).toBe(201);
    const main = r.data.id as string;
    await until(() => s.out(name).length === tasks.length, 30_000, "the tasks made");
    const tools = s.out(name).map((o) => o.data.id as string);
    // Its program is up: the task has its own copy of the folder now, so what a test writes next isn't in it.
    await until(() => tasks.every((_, i) => s.runs(`${name}-${i}`).length === 1), 30_000, "the tasks at work");
    // The main ticket rests before a task hands in, unless a test says otherwise.
    await until(async () => !(await d.api("GET", `${T(slug)}/${main}`)).data.running, 30_000, "the main ticket at rest");
    return {
      main, tools,
      async handIn(i: number) {
        gates[i].release();
        await until(() => s.out(`${name}-${i}`).length === 1, 30_000, "the hand-in");
        const out = s.out(`${name}-${i}`)[0];
        await until(async () => !(await d.api("GET", `${T(slug)}/${tools[i]}`)).data.running, 30_000, "the task's end");
        return out;
      },
      /** Nothing works in the folder any more (the finished tasks wake the main ticket). */
      rest: () => settled(d, slug, main, (v) => v.status === "review"),
    };
  }
  const handIns = async (slug: string, id: string) => (await runsOf(slug, id)).filter((r) => r.task);
  const copiedLines = async (slug: string, id: string) =>
    ((await d.api("GET", `${T(slug)}/${id}/comments`)).data as { text: string }[]).filter((c) => c.text.startsWith("Copied "));
  const act = (slug: string, id: string, undo: string, what = "undo") => phone(d, "POST", `${T(slug)}/${id}/run-undo/${undo}/${what}`, {});
  const copies = (project: string, slug: string) => {
    const dir = join(dirname(project), ".ckanban-snapshots", slug);
    return existsSync(dir) ? readdirSync(dir).sort() : [];
  };

  test("the main ticket lists it under the task's title; undo brings the old text back, redo the task's", async () => {
    writeFileSync(join(fam, "page.html"), "old text\n");
    writeFileSync(join(fam, "gone.txt"), "old file\n");
    writeFileSync(join(fam, "mine.txt"), "mine\n");
    const before = tree(fam);
    const f = await feature("fam", "undo-one", [{ title: "New prices", step: { files: { "page.html": "new text\n", "img/a.txt": "added\n" }, sh: ["rm gone.txt"] } }]);
    const ev = await events(d);
    const out = await f.handIn(0);
    expect(out).toMatchObject({ status: 200 });
    expect(out.data.message).toContain("Copied 3 files back into the project folder");
    const after = tree(fam);
    expect(after).toEqual({ "page.html": "new text\n", "img/a.txt": "added\n", "mine.txt": "mine\n" });
    const [h, ...more] = await handIns("fam", f.main);
    expect(more).toEqual([]);
    expect(h).toMatchObject({ state: "ready", count: 3, overlapped: false, task: { id: f.tools[0], title: "New prices" } });
    expect(h.files).toEqual([{ path: "gone.txt", change: "deleted" }, { path: "img/a.txt", change: "added" }, { path: "page.html", change: "changed" }]);
    // Never counted as a run's size to review, and an open chat hears of it at once.
    expect(h.lines).toBeUndefined();
    expect(h.reviewFiles).toBeUndefined();
    await until(() => ev.all.some((e) => e.type === "run-undo" && e.id === f.main), 5_000, "the event");
    ev.close();
    // The card takes the place of the line; the task itself lists nothing.
    expect(await copiedLines("fam", f.main)).toEqual([]);
    expect(await runsOf("fam", f.tools[0])).toEqual([]);
    await f.rest();

    const u = await act("fam", f.main, h.id);
    expect(u.status).toBe(200);
    expect(u.data.kept).toEqual([]);
    expect(tree(fam)).toEqual(before);
    const notes = async () => ((await d.api("GET", `${T("fam")}/${f.main}/comments`)).data as { text: string }[]).map((c) => c.text);
    expect(await notes()).toContain('Undid the work of the task "New prices": 3 files put back.');
    const again = await act("fam", f.main, h.id);
    expect(again).toMatchObject({ status: 409, data: { error: "This task's work was already undone." } });
    expect((await act("fam", f.main, h.id, "redo")).status).toBe(200);
    expect(tree(fam)).toEqual(after);
    expect(await notes()).toContain('Brought back the work of the task "New prices": 3 files.');
  }, 90_000);

  test("undoing the older of two leaves the newer work on top; newest first goes all the way back", async () => {
    writeFileSync(join(fam, "page.html"), "zero\n");
    writeFileSync(join(fam, "side.txt"), "zero\n");
    const one = await feature("fam", "older", [{ title: "First", step: { files: { "page.html": "one\n", "side.txt": "one\n" } } }]);
    await one.handIn(0);
    await one.rest();
    const two = await feature("fam", "newer", [{ title: "Second", step: { files: { "page.html": "two\n" } } }]);
    await two.handIn(0);
    await two.rest();
    const [a] = await handIns("fam", one.main);
    const u = await act("fam", one.main, a.id);
    expect(u.data.done).toEqual(["side.txt"]);
    expect(u.data.kept).toEqual([{ path: "page.html", why: "it changed again after this task's work, so it was left as it is now" }]);
    expect(readFileSync(join(fam, "page.html"), "utf8")).toBe("two\n");
    const [b] = await handIns("fam", two.main);
    expect((await act("fam", two.main, b.id)).data.kept).toEqual([]);
    expect(readFileSync(join(fam, "page.html"), "utf8")).toBe("one\n");
  }, 90_000);

  test("a clash copies nothing and leaves no copy and no entry behind", async () => {
    writeFileSync(join(fam, "page.html"), "zero\n");
    const f = await feature("fam", "clash", [{ title: "Clashing", step: { files: { "page.html": "task\n", "other.txt": "task\n" } } }]);
    writeFileSync(join(fam, "page.html"), "the user's\n");
    const had = copies(fam, "fam");
    const out = await f.handIn(0);
    expect(out.status).toBe(409);
    expect(out.data.error).toContain("Nothing was copied back yet");
    expect(readFileSync(join(fam, "page.html"), "utf8")).toBe("the user's\n");
    expect(existsSync(join(fam, "other.txt"))).toBe(false);
    expect(await handIns("fam", f.main)).toEqual([]);
    expect(copies(fam, "fam").filter((c) => !had.includes(c) && !/-r\d+-/.test(c))).toEqual([]);
  }, 60_000);

  test("two hand-ins of one feature are two entries, each with its own files only", async () => {
    const f = await feature("fam", "pair", [
      { title: "Left", step: { files: { "left.txt": "left\n" } } },
      { title: "Right", step: { files: { "right.txt": "right\n" } } },
    ]);
    await Promise.all([f.handIn(0), f.handIn(1)]);
    const list = await handIns("fam", f.main);
    expect(list.map((r) => [r.task.title, r.files.map((x: any) => x.path)]).sort()).toEqual([["Left", ["left.txt"]], ["Right", ["right.txt"]]]);
  }, 60_000);

  test("while the main ticket works in the folder: both are marked, and undo waits", async () => {
    writeFileSync(join(fam, "page.html"), "zero\n");
    const f = await feature("fam", "busy", [{ title: "Beside", step: { files: { "page.html": "task\n" } } }]);
    const gate = s.gate("busy-main");
    s.set("busy", [{ waitFile: gate.file }, {}, {}]);
    expect((await d.api("POST", `${T("fam")}/${f.main}/chat`, { text: "go on" })).status).toBe(202);
    await until(() => s.runs("busy").length === 2, 30_000, "the main ticket at work");
    await f.handIn(0);
    const [h] = await handIns("fam", f.main);
    expect(h).toMatchObject({ state: "ready", overlapped: true });
    expect((await act("fam", f.main, h.id)).status).toBe(409);
    expect(readFileSync(join(fam, "page.html"), "utf8")).toBe("task\n");
    gate.release();
    await f.rest();
    const runs = (await runsOf("fam", f.main)).filter((r) => !r.task && r.state === "ready");
    expect(runs).toMatchObject([{ overlapped: true, count: 1 }]);
  }, 90_000);

  test("after a hand-in the board was cut off in, the rest goes in with today's line and no Undo that covers only a part", async () => {
    writeFileSync(join(fam, "page.html"), "zero\n");
    const f = await feature("fam", "cutoff", [{ title: "Cut off", step: { files: { "page.html": "task\n" } } }]);
    // What a board stopped halfway leaves behind.
    const left = join(dirname(fam), ".ckanban-snapshots", "fam", `${f.main}-t1`);
    // Put there whole: the clean-up after the main ticket's run takes a half-written one for the oldest and removes it.
    const making = `${dirname(fam)}/half-done`;
    mkdirSync(making);
    mkdirSync(dirname(left), { recursive: true });
    writeFileSync(join(making, ".ckanban-run-undo.json"), JSON.stringify({
      v: 1, id: `${f.main}-t1`, board: "fam", ticket: f.main, run: 0, project: fam, task: f.tools[0], madeAt: new Date().toISOString(), madeMs: Date.now(), state: "running",
    }));
    renameSync(making, left);
    expect(await f.handIn(0)).toMatchObject({ status: 200 });
    expect(readFileSync(join(fam, "page.html"), "utf8")).toBe("task\n");
    expect(await handIns("fam", f.main)).toEqual([]);
    expect((await copiedLines("fam", f.main)).length).toBe(1);
    rmSync(left, { recursive: true });
  }, 60_000);

  test("when no copy can be made the work still goes in, with today's line and no entry", async () => {
    writeFileSync(join(noroom, "page.html"), "old\n");
    // A file where the copies' folder would be: nothing can be kept there.
    writeFileSync(join(dirname(noroom), ".ckanban-snapshots"), "in the way");
    const f = await feature("noroom", "noroom", [{ title: "No room", step: { files: { "page.html": "new\n" } } }]);
    const out = await f.handIn(0);
    expect(out).toMatchObject({ status: 200, data: { message: "Copied 1 file back into the project folder (changed `page.html`)." } });
    expect(readFileSync(join(noroom, "page.html"), "utf8")).toBe("new\n");
    expect(await handIns("noroom", f.main)).toEqual([]);
    expect((await copiedLines("noroom", f.main)).map((c) => c.text)).toEqual([`Copied 1 file of ${f.tools[0]} "No room" back into the project folder.`]);
  }, 60_000);
});

describe("an AI undoing its own ticket's run", () => {
  test("only its own reply in the way: the refusal says so and names the card's button", async () => {
    const id = await runTicket(SLUG, "self", [{ files: { "self.txt": "x\n" } }]);
    const [r] = await runsOf(SLUG, id);
    s.set("self", [{ calls: [{ method: "POST", path: `${T(SLUG)}/${id}/run-undo/${r.id}/undo`, body: {} }] }]);
    expect((await d.api("POST", `${T(SLUG)}/${id}/chat`, { text: "put it back" })).status).toBe(202);
    await until(() => s.out("self").length === 1, 30_000, "the AI's try");
    expect(s.out("self")[0]).toMatchObject({ status: 409, data: { error: 'Only your own reply is in the way: it still counts as working in this folder. Ask the user to press "Undo this run" on the card in this ticket\'s chat once your reply has ended.' } });
    await settled(d, SLUG, id, (v) => v.status === "review");
    expect(existsSync(join(d.project, "self.txt"))).toBe(true);
  }, 60_000);
});
