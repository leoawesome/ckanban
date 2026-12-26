// Outside-in contract: deleting a board stops what works there first. Without `force` nothing is deleted while a
// ticket's run, a planning chat, a visitor, a quick chat, a teammate in a meeting or a command job works; with it, all
// of them have ended before the board's folder goes, and nothing writes that folder again. See contracts/api.md
// ("Profiles").
// Every AI here is the fake one in "slow" mode: it works until it is stopped. Its stub writes down the process id of each
// one that works (the board's own short look-ups, like "auth status" or a chat's title, are left out).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon, FAKE_CLAUDE, until } from "./daemon";
import { fixtureBot, startRoomDaemon } from "./huddle-bots";
import { phone, writeRemoteJson } from "./phone";

const dir = mkdtempSync(join(tmpdir(), "ck-contract-delete-"));
const pidFile = join(dir, "pids");
let d: Daemon;

beforeAll(async () => {
  writeFileSync(pidFile, "");
  d = await startRoomDaemon({
    fakeMode: "slow",
    env: { FAKE_SLOW_MS: "240000" },
    stubs: { claude: `#!/bin/sh\ncase "$*" in *"--input-format stream-json"*) echo $$ >> "${pidFile}";; esac\nexec "${process.execPath}" "${FAKE_CLAUDE}" "$@"\n` },
  });
  fixtureBot(d, "gpt", { provider: "claude" });
  writeRemoteJson(d.home, true);
}, 60_000);

afterAll(async () => {
  await d?.stop();
  rmSync(dir, { recursive: true, force: true });
}, 30_000);

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const pids = () => readFileSync(pidFile, "utf8").split("\n").filter(Boolean).map(Number);
const folder = (slug: string) => join(d.home, "profiles", slug);
/** A new board with its own project folder. */
async function board(name: string) {
  const path = join(dir, name);
  mkdirSync(path, { recursive: true });
  const r = await d.api("POST", "/api/profiles", { name, path });
  expect(r.status).toBe(201);
  return { slug: r.data.slug as string, P: `/api/profiles/${r.data.slug}` };
}
/** Refused without force, by name and with everything still there; then deleted with it, with every AI process of `work` over. */
async function deletes(slug: string, says: string, work: () => number[] | Promise<number[]>, listed: Record<string, unknown>[]) {
  const P = `/api/profiles/${slug}`;
  const going = await until(async () => {
    const p = await work();
    return p.length && p.every(alive) ? p : null;
  }, 30_000, "the work to start");
  const no = await d.api("DELETE", P);
  expect([no.status, no.data?.error]).toEqual([409, `${says} Nothing was deleted.`]);
  expect(existsSync(join(folder(slug), "profile.json"))).toBe(true);
  expect(going.every(alive)).toBe(true);
  const now = await d.api("GET", `${P}/working`);
  expect(now.status).toBe(200);
  expect(now.data.working).toMatchObject(listed);
  const yes = await d.api("DELETE", `${P}?force=1`);
  expect([yes.status, yes.text]).toEqual([204, ""]);
  expect(going.filter(alive)).toEqual([]);
  await gone(slug);
}
/** Its folder doesn't come back, nothing works and the board is off the list. */
async function gone(slug: string) {
  await Bun.sleep(1500);
  expect(existsSync(folder(slug))).toBe(false);
  expect((await d.api("GET", "/api/restart")).data.waiting).toBe(0);
  expect((await d.api("GET", "/api/profiles")).data.some((p: any) => p.slug === slug)).toBe(false);
}
/** The process ids of the AIs started since `before`. */
const since = (before: number) => () => pids().slice(before);
const make = async (P: string, body: Record<string, unknown>) => {
  const r = await d.api("POST", `${P}/tickets`, { body: "Saw the legs.", ...body });
  expect(r.status).toBe(201);
  return r.data;
};

describe("deleting a board stops its work first", () => {
  test("a ticket a person made, at work", async () => {
    const b = await board("oak shop");
    const n = pids().length;
    const t = await make(b.P, { title: "Oak table", status: "ready", mode: "auto" });
    expect(t.main).toBe(true);
    await deletes(b.slug, "“Oak table” is working.", since(n), [{ kind: "run", id: t.id, title: "Oak table" }]);
  }, 90_000);

  test("a planning chat, and a ticket that waits for its turn doesn't start instead", async () => {
    const b = await board("plan shop");
    expect((await d.api("PATCH", b.P, { workspace: "folder", folderTurns: true })).status).toBe(200);
    const n = pids().length;
    const t = await make(b.P, { title: "Pine shelf", status: "planning", mode: "interview" });
    const listed = [{ kind: "run", id: t.id, title: "Pine shelf" }];
    await deletes(b.slug, "“Pine shelf” is working.", since(n), listed);
    const m = await board("queue shop");
    expect((await d.api("PATCH", m.P, { workspace: "folder", folderTurns: true })).status).toBe(200);
    const k = pids().length;
    // Two tasks of one feature that share the folder: the second waits for the first.
    const main = await make(m.P, { title: "Feature", status: "review" });
    const first = await make(m.P, { title: "First", partOf: main.id, status: "ready", mode: "auto" });
    await until(() => pids().length > k, 30_000, "the first task");
    await make(m.P, { title: "Second", partOf: main.id, status: "ready", mode: "auto" });
    await deletes(m.slug, "“First” is working.", since(k), [{ kind: "run", id: first.id }]);
    expect(pids().length).toBe(k + 1);
  }, 120_000);

  test("a quick chat", async () => {
    const b = await board("chat shop");
    const n = pids().length;
    const made = await phone(d, "POST", `${b.P}/chats`, { text: "What is in this folder?" });
    expect(made.status).toBe(201);
    await deletes(b.slug, "The quick chat “What is in this folder?” is working.", since(n), [{ kind: "quickChat", id: made.data.id }]);
  }, 90_000);

  test("a visitor in a ticket's chat, with a second message waiting", async () => {
    const b = await board("visit shop");
    const main = await make(b.P, { title: "Bench", status: "review" });
    // The visitor is Claude under another name, so its process is the stub's.
    const n = pids().length;
    for (const text of ["@gpt how wide is it?", "@gpt and how tall?"]) expect((await d.api("POST", `${b.P}/tickets/${main.id}/chat`, { text })).data.guestTurn).toBeTruthy();
    await deletes(b.slug, "“Bench” is working.", since(n), [{ kind: "visitor", id: main.id }]);
    expect(pids().length).toBe(n + 1);
  }, 90_000);

  test("a teammate at work in a meeting", async () => {
    const b = await board("meeting shop");
    const t = await make(b.P, { title: "Which wood", status: "review" });
    const n = pids().length;
    const h = await d.api("POST", `${b.P}/huddles`, { ticketId: t.id, roster: [{ botId: fixtureBot(d, "gpt") }] });
    expect(h.status).toBe(201);
    await until(() => pids().length > n, 30_000, "the teammate's turn");
    await deletes(b.slug, "“Which wood” is working.", since(n), [{ kind: "huddle", id: t.id, huddle: h.data.id }]);
  }, 90_000);

  test("a running command job, which isn't on a new board of the same name", async () => {
    const b = await board("job shop");
    const file = join(dir, "job.pid");
    // Its shell and what it started: both must go.
    const j = await d.api("POST", `${b.P}/jobs`, { name: "Long sanding", at: "2099-01-01 10:00", action: { kind: "command", command: `sleep 200 & echo $! > '${file}'; echo $$ >> '${file}'; wait` } });
    expect(j.status).toBe(201);
    expect((await d.api("POST", `${b.P}/jobs/${j.data.id}/run`, {})).status).toBe(200);
    const work = () => (existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map(Number) : []).filter((_, __, a) => a.length === 2);
    await deletes(b.slug, "The command “Long sanding” is running.", work, [{ kind: "job", id: j.data.id, title: "Long sanding" }]);
    const again = await board("job shop");
    expect(again.slug).toBe(b.slug);
    expect((await d.api("GET", `${again.P}/jobs`)).data).toEqual([]);
  }, 90_000);

  test("a board where nothing works goes at once", async () => {
    const b = await board("quiet shop");
    await make(b.P, { title: "Later", status: "backlog" });
    expect((await d.api("GET", `${b.P}/working`)).data).toEqual({ working: [] });
    expect((await d.api("DELETE", b.P)).status).toBe(204);
    expect(existsSync(folder(b.slug))).toBe(false);
    expect((await d.api("GET", `${b.P}/working`)).status).toBe(404);
  }, 60_000);

  test("a new board never gets the folder a deletion left behind or is still emptying", async () => {
    const b = await board("half gone");
    await make(b.P, { title: "Old shelf", status: "backlog" });
    rmSync(join(folder(b.slug), "profile.json")); // the deletion's first step
    const again = await board("half gone");
    expect(again.slug).not.toBe(b.slug);
    expect((await d.api("GET", `${again.P}/tickets`)).data).toEqual([]);
  }, 60_000);
});
