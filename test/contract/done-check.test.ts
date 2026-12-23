// Outside-in contract: the board's done check (`doneCheck` on the board, `skipDoneCheck` and `doneChecks` on a ticket,
// POST .../done-check). On a board with version history whose check is `test -f ok.txt`, with the fake Claude's
// per-ticket scripts: a run that changes files and says done is checked in its copy; a failure resumes the same
// session, and the second failure hands the ticket back (Review, blocked) with Try again and Mark done anyway; a run
// that changes nothing is never checked; the per-ticket skip; and the time limit (shortened for this test only).
// See contracts/api.md ("Done check").
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon } from "./daemon";
import { startAgentDaemon as startDaemon } from "./huddle-bots";
import { Scripts, scriptDir, settled, sh, view } from "./runs";

let d: Daemon;
let s: Scripts;
let root: string;
let slow: string;
const SLUG = "check";
const SLOW = "slow";
const LIMIT_MS = 1500;

function initRepo(dir: string) {
  mkdirSync(dir, { recursive: true });
  sh(["git", "init", "-q", "-b", "main"], dir);
  sh(["git", "config", "user.name", "Contract"], dir);
  sh(["git", "config", "user.email", "contract@example.com"], dir);
  if (!existsSync(join(dir, "README.md"))) writeFileSync(join(dir, "README.md"), "# Contract test project\n");
  sh(["git", "add", "-A"], dir);
  sh(["git", "commit", "-q", "-m", "first"], dir);
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "ck-contract-donecheck-"));
  s = new Scripts(scriptDir(root));
  slow = join(root, "slow", "project");
  initRepo(slow);
  d = await startDaemon({
    env: { FAKE_SCRIPT_DIR: s.dir, CKANBAN_DONE_CHECK_LIMIT_MS: String(LIMIT_MS) },
    before: ({ project }) => initRepo(project),
  });
  expect((await d.api("POST", "/api/profiles", { name: "Check", path: d.project })).status).toBe(201);
  expect((await d.api("POST", "/api/profiles", { name: "Slow", path: slow })).status).toBe(201);
  const set = await d.api("PATCH", `/api/profiles/${SLUG}`, { doneCheck: "  test -f ok.txt " });
  expect(set.status).toBe(200);
  expect(set.data.doneCheck).toBe("test -f ok.txt");
  expect((await d.api("PATCH", `/api/profiles/${SLOW}`, { doneCheck: "sleep 30" })).status).toBe(200);
}, 60_000);

afterAll(async () => {
  await d?.stop();
  rmSync(root, { recursive: true, force: true });
}, 30_000);

const T = (slug: string) => `/api/profiles/${slug}/tickets`;
const states = (t: any) => (t.doneChecks ?? []).map((e: any) => e.state);

async function create(slug: string, title: string, body: string, status = "ready"): Promise<any> {
  const r = await d.api("POST", T(slug), { title, body, status, mode: "auto" });
  expect(r.status).toBe(201);
  return r.data;
}

describe("done check", () => {
  test("the board suggests a command; a run that ended can't change it", async () => {
    const none = await d.api("POST", `/api/profiles/${SLUG}/detect-check`, {});
    expect(none.status).toBe(200);
    expect(none.data).toEqual({ command: "", from: null });
    writeFileSync(join(d.project, "package.json"), JSON.stringify({ scripts: { test: "vitest" } }));
    const found = await d.api("POST", `/api/profiles/${SLUG}/detect-check`, {});
    expect(found.data).toEqual({ command: "npm test", from: "package.json" });
    rmSync(join(d.project, "package.json"));
    const t = await create(SLUG, "Bystander", "x", "backlog");
    const byRun = await d.api("PATCH", `/api/profiles/${SLUG}`, { doneCheck: "true" }, { "x-ckanban-run": `${SLUG}/${t.id}` });
    expect(byRun.status).toBe(403);
    const skipByRun = await d.api("PATCH", `${T(SLUG)}/${t.id}`, { skipDoneCheck: true }, { "x-ckanban-run": `${SLUG}/${t.id}` });
    expect(skipByRun.status).toBe(403);
  });

  test("a run that changed files and passes the check ends done, and its prompt names the check", async () => {
    const tag = s.set("pass", [{ files: { "ok.txt": "ok\n" } }]);
    const t = await create(SLUG, "Passes", `x ${tag}`);
    const v = await settled(d, SLUG, t.id, (x) => x.status === "review");
    expect(v.outcome).toBe("done");
    expect(states(v)).toEqual(["passed"]);
    expect(v.doneChecks[0]).toMatchObject({ command: "test -f ok.txt", try: 1, exitCode: 0, timedOut: false });
    expect(s.runs("pass")[0].prompt).toContain("the board runs `test -f ok.txt`");
  }, 60_000);

  test("a failing check resumes Claude once, then hands the ticket back; Try again runs another round", async () => {
    const tag = s.set("fail", [{ files: { "a.txt": "a\n" } }, { files: { "b.txt": "b\n" } }]);
    const t = await create(SLUG, "Fails twice", `x ${tag}`);
    const v = await settled(d, SLUG, t.id, (x) => x.status === "review", 60_000);
    expect(v.outcome).toBe("blocked");
    expect(states(v)).toEqual(["failed", "gaveUp"]);
    expect(v.doneChecks[1]).toMatchObject({ try: 2, exitCode: 1, timedOut: false });
    expect(v.attention?.label).toBe("Done check failed");
    const runs = s.runs("fail");
    expect(runs.length).toBe(2);
    // The second run resumed the same session with the failure.
    expect(runs[1].args).toContain("--resume");
    // A run that ended can't answer it, and it is answered only while it waits.
    expect((await d.api("POST", `${T(SLUG)}/${t.id}/done-check`, { action: "retry" }, { "x-ckanban-run": `${SLUG}/${t.id}` })).status).toBe(403);
    expect((await d.api("POST", `${T(SLUG)}/${t.id}/done-check`, { action: "nope" })).status).toBe(400);
    s.set("fail", [{ files: { "ok.txt": "ok\n" } }]);
    const again = await d.api("POST", `${T(SLUG)}/${t.id}/done-check`, { action: "retry" });
    expect(again.status).toBe(202);
    const w = await settled(d, SLUG, t.id, (x) => x.status === "review" && states(x).at(-1) === "passed", 60_000);
    expect(w.outcome).toBe("done");
    expect(states(w)).toEqual(["failed", "gaveUp", "retry", "passed"]);
    expect(w.doneChecks.at(-1).try).toBe(1);
    expect((await d.api("POST", `${T(SLUG)}/${t.id}/done-check`, { action: "override" })).status).toBe(409);
  }, 120_000);

  test("Mark done anyway ends the ticket as a pass would and logs the skip", async () => {
    const tag = s.set("override", [{ files: { "a.txt": "a\n" } }, { files: { "b.txt": "b\n" } }]);
    const t = await create(SLUG, "Override", `x ${tag}`);
    await settled(d, SLUG, t.id, (x) => x.outcome === "blocked", 60_000);
    const r = await d.api("POST", `${T(SLUG)}/${t.id}/done-check`, { action: "override" });
    expect(r.status).toBe(200);
    expect(r.data.outcome).toBe("done");
    expect(states(r.data)).toEqual(["failed", "gaveUp", "overridden"]);
  }, 120_000);

  test("a run that changes no files is never checked", async () => {
    const tag = s.set("nochange", [{}]);
    const t = await create(SLUG, "No change", `x ${tag}`);
    const v = await settled(d, SLUG, t.id, (x) => x.status === "review");
    expect(v.outcome).toBe("done");
    expect(v.doneChecks ?? []).toEqual([]);
  }, 60_000);

  test("a skipped ticket is not checked and says so", async () => {
    const tag = s.set("skip", [{ files: { "a.txt": "a\n" } }]);
    const t = await create(SLUG, "Skip", `x ${tag}`, "backlog");
    const p = await d.api("PATCH", `${T(SLUG)}/${t.id}`, { skipDoneCheck: true });
    expect(p.status).toBe(200);
    expect(p.data.skipDoneCheck).toBe(true);
    expect((await d.api("PATCH", `${T(SLUG)}/${t.id}`, { status: "ready" })).status).toBe(200);
    const v = await settled(d, SLUG, t.id, (x) => x.status === "review");
    expect(v.outcome).toBe("done");
    expect(states(v)).toEqual(["skipped"]);
    expect(s.runs("skip")[0].prompt).not.toContain("# Done check");
  }, 60_000);

  test("a check over the time limit counts as a failure", async () => {
    const tag = s.set("slow", [{ files: { "a.txt": "a\n" } }, { files: { "b.txt": "b\n" } }]);
    const t = await create(SLOW, "Slow", `x ${tag}`);
    const v = await settled(d, SLOW, t.id, (x) => x.status === "review", 60_000);
    expect(v.outcome).toBe("blocked");
    expect(states(v)).toEqual(["failed", "gaveUp"]);
    expect(v.doneChecks[0].timedOut).toBe(true);
    expect(v.doneChecks[0].durationMs).toBeLessThan(LIMIT_MS + 6000);
    expect((await view(d, SLOW, t.id)).error).toBeNull();
  }, 60_000);
});
