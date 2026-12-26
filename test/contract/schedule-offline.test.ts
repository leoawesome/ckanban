// Outside-in contract: a schedule's ticket whose first start can't fetch the project's latest version (its online copy
// can't be reached) waits in Ready, tries again by itself and starts once the fetch works, up to 4 hours after the
// schedule was due; then it ends blocked with the usual message. See contracts/api.md (Schedules).
//
// Each case has a board of its own on a clone with a local bare "remote"; the remote is made unreachable by moving it
// away. CKANBAN_TICK_MS and CKANBAN_ONLINE_RETRY_MS make the board look and try every half second. The 4 hours are
// tested with schedules already due that long ago.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon, until } from "./daemon";
import { readJsonl } from "./files";
import { defaultId, startRoomDaemon } from "./huddle-bots";
import { sh } from "./runs";

let d: Daemon;
let root: string;
const HOUR = 3_600_000;
const UNREACHABLE = "Couldn't reach the online copy of your project";
const WAITS = /^Can't reach the online copy of your project, trying again until .*\d+:\d\d$/;
/** Due this long ago when the daemon starts: enough left of the 4 hours for a wait to begin. */
const LEFT_MS = 20_000;

const project = (slug: string) => join(root, slug, "project");
const remote = (slug: string) => join(root, slug, "remote.git");
const away = (slug: string) => join(root, slug, "away.git");
const offline = (slug: string) => renameSync(remote(slug), away(slug));
const online = (slug: string) => renameSync(away(slug), remote(slug));

const git = (dir: string, ...args: string[]) => sh(["git", "-c", "user.name=Contract", "-c", "user.email=contract@example.com", ...args], dir);

/** A commit on the remote's main that the board's folder doesn't have, made while nobody can reach it by its address. */
function commitElsewhere(slug: string, file: string) {
  const dir = mkdtempSync(join(root, "other-"));
  git(root, "clone", "-q", away(slug), dir);
  writeFileSync(join(dir, file), "new\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", file);
  git(dir, "push", "-q", "origin", "main");
}

function board(home: string, slug: string, schedules: { id: string; dueAgo: number }[] = []) {
  const dir = join(home, "profiles", slug);
  mkdirSync(join(dir, "schedules"), { recursive: true });
  mkdirSync(project(slug), { recursive: true });
  writeFileSync(join(project(slug), "README.md"), "# Test\n");
  git(root, "init", "-q", "--bare", "-b", "main", remote(slug));
  git(project(slug), "init", "-q", "-b", "main");
  git(project(slug), "add", "-A");
  git(project(slug), "commit", "-q", "-m", "first");
  git(project(slug), "remote", "add", "origin", remote(slug));
  git(project(slug), "push", "-q", "-u", "origin", "main");
  const now = Date.now();
  const at = new Date(now - 86_400_000).toISOString();
  writeFileSync(join(dir, "profile.json"), `${JSON.stringify({ name: slug, slug, path: project(slug), baseBranch: "main", model: null, createdAt: at }, null, 2)}\n`);
  for (const s of schedules) {
    writeFileSync(join(dir, "schedules", `${s.id}.json`), `${JSON.stringify({
      id: s.id, name: s.id, teammate: defaultId, title: s.id, cron: "0 3 1 1 *", mode: "auto", body: "Go.", enabled: true, skipIfRunning: true,
      tags: [], quiet: false, model: null, partOf: null, createdAt: at, updatedAt: at, lastFiredAt: null, lastError: null, nextRunAt: new Date(now - s.dueAgo).toISOString(),
    }, null, 2)}\n`);
  }
}

const P = (slug: string) => `/api/profiles/${slug}`;
const T = async (slug: string, id: string) => (await d.api("GET", `${P(slug)}/tickets/${id}`)).data;
const texts = async (slug: string, id: string): Promise<string[]> => (await d.api("GET", `${P(slug)}/tickets/${id}/comments`)).data.map((c: any) => c.text);
const count = (list: string[], what: string | RegExp) => list.filter((t) => (typeof what === "string" ? t.includes(what) : what.test(t))).length;
const began = (list: string[]) => count(list, "trying again until");
const START = "The online copy of your project can be reached again: the run starts.";

/** Takes the board offline and fires a new schedule by hand; answers the schedule and its ticket once it waits. */
async function waiting(slug: string, extra: Record<string, unknown> = { teammate: defaultId }) {
  offline(slug);
  const s = (await d.api("POST", `${P(slug)}/schedules`, { name: "Post", title: "Post", body: "Go.", cron: "0 3 1 1 *", ...extra })).data;
  const run = await d.api("POST", `${P(slug)}/schedules/${s.id}/run`, {});
  expect(run.data.entry.kind).toBe("fired");
  const id = run.data.entry.ticketId as string;
  await waits(slug, id);
  return { s, id };
}

async function waits(slug: string, id: string) {
  const t = await until(async () => {
    const x = await T(slug, id);
    if (["blocked", "failed"].includes(x.outcome)) throw new Error(`it ended ${x.outcome}: ${x.error}`);
    return x.waitsForAi?.online && !x.running ? x : null;
  }, 20_000, `${slug}/${id} to wait`);
  expect(t).toMatchObject({ status: "ready", outcome: null, error: null, attention: null });
  expect(t.waitsForAi.why).toMatch(WAITS);
  return t;
}

const ended = (slug: string, id: string) => until(async () => {
  const t = await T(slug, id);
  return t.runEndedAt && !t.running ? t : null;
}, 30_000, `${slug}/${id} to run and end`);

const fired = (slug: string, sid: string) => until(() => {
  const e = readJsonl(join(d.home, "profiles", slug, "schedules", `${sid}.history.jsonl`)).find((x) => x.kind === "fired");
  return e?.ticketId as string | undefined;
}, 20_000, `${sid} to fire`);

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "ck-contract-offline-"));
  d = await startRoomDaemon({
    env: { CKANBAN_TICK_MS: "500", CKANBAN_ONLINE_RETRY_MS: "500" },
    before: ({ home }) => {
      for (const slug of ["back", "stop", "move", "write", "gone", "skip", "hand", "again", "task", "job"]) board(home, slug);
      board(home, "ends", [{ id: "ends0one", dueAgo: 4 * HOUR - LEFT_MS }]);
      board(home, "late", [{ id: "late0one", dueAgo: 5 * HOUR }]);
      offline("ends");
      offline("late");
    },
  });
}, 60_000);

afterAll(async () => {
  await d?.stop();
  rmSync(root, { recursive: true, force: true });
}, 30_000);

test("the wait ends 4 hours after the schedule was due, blocked with the usual message, once", async () => {
  const id = await fired("ends", "ends0one");
  // On a busy Mac the wait can end before the first look at it; its "trying again" note below shows that it waited.
  const t = await until(async () => {
    const x = await T("ends", id);
    return x.outcome === "blocked" ? x : null;
  }, 30_000, "the wait to end");
  expect(t).toMatchObject({ status: "review", running: false, waitsForAi: null, attention: { kind: "blocked" } });
  expect(t.error).toStartWith(UNREACHABLE);
  // It stays ended, also once the online copy is back.
  online("ends");
  await Bun.sleep(2_000);
  expect(await T("ends", id)).toMatchObject({ status: "review", outcome: "blocked", running: false });
  const said = await texts("ends", id);
  expect([began(said), count(said, `Could not start: ${UNREACHABLE}`), count(said, START)]).toEqual([1, 1, 0]);
}, 60_000);

test("caught up more than 4 hours late, it gets its one normal try", async () => {
  const id = await fired("late", "late0one");
  const t = await until(async () => {
    const x = await T("late", id);
    return x.outcome && !x.running ? x : null;
  }, 20_000, "the late try to end");
  expect(t).toMatchObject({ status: "review", outcome: "blocked" });
  const said = await texts("late", id);
  expect([began(said), count(said, `Could not start: ${UNREACHABLE}`)]).toEqual([0, 1]);
}, 60_000);

test("it starts by itself once the online copy is back, from the version there now, with one note each", async () => {
  const { id } = await waiting("back");
  commitElsewhere("back", "added-meanwhile.txt");
  // A few tries later it still waits, and says so only once.
  await Bun.sleep(2_000);
  await waits("back", id);
  expect(began(await texts("back", id))).toBe(1);
  online("back");
  const t = await ended("back", id);
  expect(t.waitsForAi ?? null).toBeNull();
  expect(t.runCount).toBe(1);
  expect(existsSync(join(t.worktree, "added-meanwhile.txt"))).toBe(true);
  const said = await texts("back", id);
  expect([began(said), count(said, START), count(said, "Could not start")]).toEqual([1, 1, 0]);
}, 60_000);

test("the wait survives a restart of the board", async () => {
  const { id } = await waiting("again");
  const before = (await T("again", id)).waitsForAi;
  d.kill();
  await d.respawn();
  const t = await waits("again", id);
  expect(t.waitsForAi).toMatchObject({ since: before.since, until: before.until });
  expect(began(await texts("again", id))).toBe(1);
  online("again");
  await ended("again", id);
  expect(count(await texts("again", id), START)).toBe(1);
}, 60_000);

test("the schedule's next run is skipped while its ticket waits", async () => {
  const { s, id } = await waiting("skip");
  const run = await d.api("POST", `${P("skip")}/schedules/${s.id}/run`, {});
  expect(run.data.entry).toMatchObject({ kind: "skipped", ticketId: id });
  online("skip");
  await ended("skip", id);
}, 60_000);

test("a waiting ticket the user stops or moves doesn't start any more", async () => {
  const [a, b] = [await waiting("stop"), await waiting("move")];
  expect((await d.api("POST", `${P("stop")}/tickets/${a.id}/stop`, {})).data.stopped).toBe(true);
  expect(await T("stop", a.id)).toMatchObject({ status: "review", outcome: "stopped", waitsForAi: null });
  expect((await d.api("PATCH", `${P("move")}/tickets/${b.id}`, { status: "backlog" })).status).toBe(200);
  online("stop");
  online("move");
  await Bun.sleep(2_500);
  for (const [slug, id, status] of [["stop", a.id, "review"], ["move", b.id, "backlog"]]) {
    const t = await T(slug, id);
    expect(t).toMatchObject({ status, running: false, waitsForAi: null });
    expect(t.runCount ?? 0).toBe(0);
  }
}, 60_000);

test("a schedule's task of a main ticket in Done waits without waking it, on the main ticket's teammate", async () => {
  const main = (await d.api("POST", `${P("task")}/tickets`, { title: "Desk", body: "", main: true })).data;
  expect((await d.api("PATCH", `${P("task")}/tickets/${main.id}`, { status: "done" })).status).toBe(200);
  const { id } = await waiting("task", { partOf: main.id });
  const t = await T("task", id);
  expect(t).toMatchObject({ tool: true, parentId: main.id });
  expect(t.teammate).toBe(defaultId);
  await Bun.sleep(1_500);
  const quiet = await T("task", main.id);
  expect(quiet).toMatchObject({ status: "done", running: false, runCount: 0, attention: null });
  expect(quiet.wokeFromDone ?? null).toBeNull();
  online("task");
  const end = await ended("task", id);
  expect(end).toMatchObject({ outcome: "done", runCount: 1 });
  expect((await T("task", main.id)).status).toBe("done");
}, 60_000);

test("a deleted waiting ticket is gone for good", async () => {
  const { id } = await waiting("gone");
  expect((await d.api("DELETE", `${P("gone")}/tickets/${id}`)).status).toBeLessThan(300);
  online("gone");
  await Bun.sleep(2_000);
  expect((await d.api("GET", `${P("gone")}/tickets/${id}`)).status).toBe(404);
}, 60_000);

test("a message to a waiting ticket takes over: it is tried at once, as any message, and only that run starts", async () => {
  const { id } = await waiting("write");
  // Still unreachable: the message's own try stops at once with the usual message, and nothing waits any more.
  expect((await d.api("POST", `${P("write")}/tickets/${id}/chat`, { text: "try now" })).status).toBe(202);
  const t = await until(async () => {
    const x = await T("write", id);
    return x.outcome === "blocked" && !x.running ? x : null;
  }, 20_000, "the message's try to end");
  expect(t.waitsForAi ?? null).toBeNull();
  online("write");
  await Bun.sleep(2_000);
  expect(await T("write", id)).toMatchObject({ outcome: "blocked", running: false });
  expect((await d.api("POST", `${P("write")}/tickets/${id}/chat`, { text: "again" })).status).toBe(202);
  await ended("write", id);
  await Bun.sleep(1_500);
  expect((await T("write", id)).runCount).toBe(1);
  expect(count(await texts("write", id), START)).toBe(0);
}, 60_000);

test("a one-time job's ticket waits the same way and starts once the online copy is back", async () => {
  offline("job");
  const j = await d.api("POST", `${P("job")}/jobs`, { name: "Post once", at: new Date(Date.now() + 1_000).toISOString(), action: { kind: "ticket", title: "Post once", body: "Go." } });
  expect(j.status).toBe(201);
  const id = await until(async () => (await d.api("GET", `${P("job")}/jobs/${j.data.id}`)).data.result?.ticketId as string | undefined, 20_000, "the job to fire");
  await waits("job", id);
  online("job");
  const t = await ended("job", id);
  expect(t).toMatchObject({ runCount: 1, outcome: "done" });
  const said = await texts("job", id);
  expect([began(said), count(said, START), count(said, "Could not start")]).toEqual([1, 1, 0]);
}, 60_000);

test("a ticket started by hand still stops at once with the usual message", async () => {
  offline("hand");
  const made = await d.api("POST", `${P("hand")}/tickets`, { title: "By hand", body: "Go.", status: "ready", mode: "auto" });
  const t = await until(async () => {
    const x = await T("hand", made.data.id);
    return x.outcome && !x.running ? x : null;
  }, 20_000, "the start to fail");
  expect(t).toMatchObject({ status: "review", outcome: "blocked" });
  expect(t.error).toStartWith(UNREACHABLE);
  expect(t.waitsForAi ?? null).toBeNull();
  expect(readFileSync(join(d.home, "profiles", "hand", "tickets", t.id, "ticket.md"), "utf8")).not.toContain("scheduleDue");
}, 60_000);
