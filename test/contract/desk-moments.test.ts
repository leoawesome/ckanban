// Outside-in contract: the desk in the odd moments (contracts/api.md "The desk"): a board that stops between a hand-over
// and the new one's start, Send pressed twice, a teammate deleted while the user's message waits for it, and Undo at a
// desk whose teammate is gone.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon, until } from "./daemon";
import { startLegacyDaemon as startDaemon } from "./legacy-team";
import { readJsonl } from "./files";
import { Scripts, type Step, scriptDir, settled, view } from "./runs";

let d: Daemon;
const s = new Scripts(scriptDir(mkdtempSync(join(tmpdir(), "ck-contract-moments-"))));
const HEARD = join(s.dir, "heard.jsonl");
const P = "/api/profiles/desk";
const T = (id: string) => `${P}/tickets/${id}`;
const heard = (t: string) => (existsSync(HEARD) ? readJsonl(HEARD) : []).filter((l: any) => l.text.includes(t)).length;
beforeAll(async () => {
  d = await startDaemon({ env: { FAKE_SCRIPT_DIR: s.dir, FAKE_TRANSCRIPT: "1", CKANBAN_TICK_MS: "300", FAKE_HEARD_FILE: HEARD, CKANBAN_SNAPSHOT_LIMIT_MS: "8000" } });
  expect((await d.api("POST", "/api/profiles", { name: "Desk", path: d.project })).status).toBe(201);
}, 60_000);
afterAll(async () => { await d?.stop(); }, 30_000);

let n = 0;
/** A ticket whose teammate rests at its limit. */
async function resting(then: Step[] = [{ summary: "Carried on." }], more: object = {}) {
  const name = `r-${++n}`;
  const tag = s.set(name, [{ mode: "limit", limitResetInS: 3600 }, ...then]);
  const t = (await d.api("POST", `${P}/tickets`, { title: name, body: `x ${tag}`, mode: "auto", status: "ready", ...more })).data;
  await settled(d, "desk", t.id, (x) => x.outcome === "limit");
  return t.id as string;
}
/** A ticket at work until its gate opens. */
async function working(name: string, teammate: string) {
  const g = s.gate(name);
  const tag = s.set(name, [{ waitFile: g.file, summary: "First." }, { summary: "Carried on." }, { summary: "More." }, { summary: "More." }]);
  const t = (await d.api("POST", `${P}/tickets`, { title: name, body: `x ${tag}`, mode: "auto", status: "ready", teammate })).data;
  await until(async () => (await view(d, "desk", t.id)).running && s.runs(name).length === 1, 20_000, `${name} to run`);
  return t.id as string;
}
const write = (id: string, text: string) => d.api("POST", `${T(id)}/chat`, { text });
const mate = async (name: string, provider = "claude") => expect((await d.api("POST", `${P}/huddle-presets`, { name, prompt: `You are ${name}.`, provider })).status).toBe(201);
/** Deletes `name`; everything it has goes to `who`. Answers the deletion's id. */
async function remove(name: string, who: string) {
  const h = (await d.api("GET", `${P}/teammates/${name}/handover`)).data;
  const r = await d.api("POST", `${P}/teammates/${name}/delete`, { takers: Object.fromEntries([...h.jobs, ...h.desks].map((i: any) => [i.key, who])) });
  expect([r.status, r.data.error]).toEqual([200, undefined]);
  return r.data.deleted.id as string;
}

test("the board stops between a carry on and the new one's start: the waiting message goes out at the next start", async () => {
  // A folder whose copy takes seconds, so the board can be stopped in between.
  const git = join(d.project, "..", "slow-git");
  mkdirSync(git);
  writeFileSync(join(git, "a.txt"), "a");
  const run = (...a: string[]) => expect(Bun.spawnSync(["git", "-c", "user.name=C", "-c", "user.email=c@example.com", ...a], { cwd: git }).exitCode).toBe(0);
  run("init", "-q"); run("add", "-A"); run("commit", "-q", "-m", "first");
  expect((await d.api("POST", "/api/profiles", { name: "Slow", path: git, worktrees: false })).status).toBe(201);
  const S = "/api/profiles/slow/tickets";
  const tag = s.set("dies", [{ mode: "limit", limitResetInS: 3600 }, { summary: "x" }]);
  const t = (await d.api("POST", S, { title: "Dies", body: `x ${tag}`, mode: "auto", status: "ready" })).data;
  const { worktree } = await settled(d, "slow", t.id, (x) => x.outcome === "limit");
  await d.api("POST", `${S}/${t.id}/chat`, { text: "waits through the crash" });
  run("config", "filter.slow.clean", 'case "$GIT_INDEX_FILE" in */ck-rewind-*) sleep 4;; esac; cat');
  writeFileSync(join(worktree ?? git, ".gitattributes"), "*.txt filter=slow\n");
  writeFileSync(join(worktree ?? git, "a.txt"), "b");
  const c = d.api("POST", `${S}/${t.id}/desk/carry`, { who: "codex" }).catch(() => null);
  await until(async () => ((await view(d, "slow", t.id)).conversationProvider === "codex" ? true : null), 20_000, "the hand-over");
  d.kill("SIGKILL");
  await c;
  await d.respawn();
  const v = await settled(d, "slow", t.id, (x) => !x.running && !!x.sessionStarted && !(x.queued ?? []).length, 40_000);
  expect(v.desk.who).toBe("codex");
}, 90_000);

test("two clicks on Send for an unsent message send it once", async () => {
  for (let i = 0; i < 4; i++) {
    const id = await resting();
    const words = `send-twice-${i}.`;
    await write(id, words);
    await d.api("PATCH", T(id), { status: "backlog" });
    const q = (await view(d, "desk", id)).queued[0];
    expect(q.state).toBe("unsent");
    const r = await Promise.all([1, 2].map(() => d.api("POST", `${T(id)}/queued/${q.id}`, {})));
    await Bun.sleep(1500);
    await settled(d, "desk", id, (x) => !x.running);
    expect([r.filter((x) => x.status === 202).length, heard(words)]).toEqual([1, 1]);
  }
}, 120_000);

test("deleting a teammate at work: the message it hadn't read reaches whoever takes the desk, also after Undo", async () => {
  await mate("walker"); await mate("taker");
  const a = await working("gives", "walker");
  await write(a, "unread-by-walker.");
  await remove("walker", "taker");
  const v = await settled(d, "desk", a, (x) => !x.running && s.runs("gives").length > 1, 30_000);
  expect([v.desk.who, v.queued ?? [], heard("unread-by-walker.")]).toEqual(["taker", [], 1]);
  await mate("runner");
  const b = await working("comes-back", "runner");
  await write(b, "unread-by-runner.");
  const id = await remove("runner", "taker");
  expect((await d.api("POST", `${P}/teammates/undo-delete`, { id })).status).toBe(200);
  const w = await settled(d, "desk", b, (x) => !x.running && s.runs("comes-back").length > 1, 30_000);
  expect([w.desk.who, w.queued ?? [], heard("unread-by-runner.")]).toEqual(["runner", [], 1]);
}, 90_000);

test("deleting a teammate that looks at a picture: whoever takes the desk can't start work the user didn't pick", async () => {
  await mate("looker");
  const g = s.gate("picture");
  const img = `![image](/api/attachments/${"a".repeat(32)}.png)`;
  const own = (body: object) => ({ method: "PATCH", path: T("{ticket}"), body });
  s.set("picture", [{ waitFile: g.file }, { calls: [own({ body: `${img}\n\n## Next step\nPay it\n\n## Scope\nScreen changes: no` }), own({ status: "ready" })], text: "On it." }]);
  const t = (await d.api("POST", `${P}/tickets`, { title: "", body: img, status: "backlog", fromPicture: true, teammate: "looker" })).data;
  await Bun.write(join(s.dir, `desk--${t.id}.name`), "picture");
  expect((await d.api("PATCH", T(t.id), { status: "planning" })).status).toBe(200);
  await until(() => s.runs("picture").length === 1, 20_000, "the look");
  await remove("looker", "taker");
  await until(() => s.out("picture").length === 2, 30_000, "the taker's move");
  expect(s.out("picture").map((c) => c.status)).toEqual([200, 409]);
}, 60_000);

test("a hand-over that starts at once keeps whether the user had picked a step", async () => {
  // The fake Codex follows no script, so what the board remembers for the start check is read instead.
  for (const picked of [false, true]) {
    const name = `handed-${picked}`;
    const t = (await d.api("POST", `${P}/tickets`, { title: "", body: `![image](/api/attachments/${"a".repeat(32)}.png)`, status: "backlog", fromPicture: true })).data;
    s.set(name, [...(picked ? [{ text: "A bill." }] : []), { mode: "limit", limitResetInS: 3600 }]);
    await Bun.write(join(s.dir, `desk--${t.id}.name`), name);
    await d.api("PATCH", T(t.id), { status: "planning" });
    const ran = (n: number) => settled(d, "desk", t.id, (x) => !x.running && s.runs(name).length === n);
    await ran(1);
    if (picked) { await write(t.id, "Pay it"); await ran(2); }
    const r = await d.api("POST", `${T(t.id)}/handoff`, { provider: "codex" });
    expect(r.status, r.text).toBe(202);
    const v = await settled(d, "desk", t.id, (x) => x.sessionStarted && !x.running);
    expect([v.conversationProvider, v.fromLink.asked]).toEqual(["codex", picked || undefined]);
  }
}, 60_000);

test("a teammate who just got a desk is deleted too: the work goes on with the last one, or with it after Undo", async () => {
  await mate("ga"); await mate("gb"); await mate("gc");
  const a = await working("chain", "ga");
  await remove("ga", "gb");
  const b = await remove("gb", "gc");
  await Bun.sleep(13_000);
  const v = await settled(d, "desk", a, (x) => !x.running);
  expect([v.desk.who, s.runs("chain").length]).toEqual(["gc", 2]);
  expect((await d.api("POST", `${P}/teammates/undo-delete`, { id: b })).status).toBe(200);
  await mate("ka");
  const c = await working("chain-undone", "ka");
  await remove("ka", "gb");
  const k = await remove("gb", "gc");
  expect((await d.api("POST", `${P}/teammates/undo-delete`, { id: k })).status).toBe(200);
  await Bun.sleep(13_000);
  const w = await settled(d, "desk", c, (x) => !x.running);
  expect([w.desk.who, s.runs("chain-undone").length]).toEqual(["gb", 2]);
}, 120_000);

test("in the seconds after a deletion, Send now on the message that waited works", async () => {
  await mate("dozer");
  const id = await resting([{ summary: "By taker." }, { summary: "More." }], { teammate: "dozer" });
  await write(id, "send-in-gap.");
  await remove("dozer", "taker");
  const q = (await view(d, "desk", id)).queued[0];
  expect((await d.api("POST", `${T(id)}/queued/${q.id}`, {})).status).toBe(202);
  await settled(d, "desk", id, (y) => !y.running && y.sessionStarted, 30_000);
  expect(heard("send-in-gap.")).toBe(1);
}, 60_000);

test("Undo at a desk never puts a deleted teammate back there; undoing the deletion offers it again", async () => {
  await mate("gone");
  const id = await resting([{ summary: "x" }, { summary: "y" }], { teammate: "gone" });
  expect((await d.api("POST", `${T(id)}/desk/carry`, { who: "codex" })).status).toBe(202);
  await settled(d, "desk", id, (x) => !x.running && x.sessionStarted);
  expect((await view(d, "desk", id)).desk.undo.who).toBe("gone");
  const del = await remove("gone", "taker");
  expect((await view(d, "desk", id)).desk.undo).toBeUndefined();
  const u = await d.api("POST", `${T(id)}/desk/undo`, {});
  expect([u.status, u.data.error]).toEqual([409, "@gone was deleted, so it can't come back to this desk."]);
  expect((await d.api("POST", `${P}/teammates/undo-delete`, { id: del })).status).toBe(200);
  expect((await d.api("POST", `${T(id)}/desk/undo`, {})).status).toBe(200);
  expect((await view(d, "desk", id)).desk.who).toBe("gone");
}, 60_000);

// Before the next one, which leaves Codex at its limit.
test("a visitor that finishes after the desk changed hands names the one who sits there now", async () => {
  const g = s.gate("handed");
  const tag = s.set("handed", [{ waitFile: g.file, mode: "limit", limitResetInS: 3600 }, { summary: "Claude again." }]);
  const t = (await d.api("POST", `${P}/tickets`, { title: "handed", body: `x ${tag}`, mode: "auto", status: "ready" })).data;
  await until(() => s.runs("handed").length || null, 20_000, "the desk's run");
  expect((await write(t.id, "@codex SLOW-START what do you think?")).status).toBe(202);
  const turn = async () => (await view(d, "desk", t.id)).guestTurns[0];
  await until(async () => ((await turn())?.status === "working" ? true : null), 20_000, "the visitor");
  g.release();
  await settled(d, "desk", t.id, (x) => x.outcome === "limit");
  expect((await d.api("POST", `${T(t.id)}/desk/carry`, { who: "grok" })).status).toBe(202);
  expect((await turn()).status).toBe("working");
  const done = await until(async () => { const x = await turn(); return x.status === "done" ? x : null; }, 30_000, "its answer");
  expect(done.statusLine).toStartWith("Grok gets ");
}, 60_000);

test("a message that waits for a visitor who is deleted is answered by nobody, and waits again after Undo", async () => {
  await mate("gptone", "codex");
  const t = (await d.api("POST", `${P}/tickets`, { title: "Visited", body: "x" })).data;
  await write(t.id, "@gptone SLOW visit-words LIMIT");
  const turn = async () => (await view(d, "desk", t.id)).guestTurns?.[0];
  await until(async () => ((await turn())?.status === "held" ? true : null), 20_000, "the held visit");
  const before = await turn();
  expect((await d.api("GET", `${P}/teammates/gptone/handover`)).data.leaves.visits).toEqual([expect.objectContaining({ ticketId: t.id, answers: false, unanswered: 1 })]);
  const id = await remove("gptone", "taker");
  const said = await until(async () => { const x = await turn(); return /was deleted/.test(x.statusLine) ? x : null; }, 20_000, "the line");
  await Bun.sleep(2000);
  expect([(await turn()).status, said.text]).toEqual(["held", before.text]);
  expect((await d.api("POST", `${T(t.id)}/queued/${before.id}`, {})).status).toBe(409);
  expect((await d.api("POST", `${P}/teammates/undo-delete`, { id })).status).toBe(200);
  await until(async () => { const x = await turn(); return x.status === "held" && !/was deleted/.test(x.statusLine) ? x : null; }, 20_000, "it waits as before");
}, 60_000);
