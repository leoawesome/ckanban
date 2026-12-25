// Outside-in contract: the desk (contracts/api.md "The desk"). A ticket's `desk` block (who works there, in what state,
// who visits), a message that waits for a resting teammate (`queued[].state: "held"`), try now, start again at a time,
// carry on with someone else and undo, who can carry on, and a new ticket whose teammate rests.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon, until } from "./daemon";
import { startLegacyDaemon as startDaemon } from "./legacy-team";
import { parseTicketFile, readJsonl } from "./files";
import { phone, writeRemoteJson } from "./phone";
import { Scripts, type Step, running, scriptDir, settled, view } from "./runs";
import { schemaProblems } from "./schema";
import { MANY_USER_REQUESTS_MS, asUser } from "./user-browser";

let d: Daemon;
const s = new Scripts(scriptDir(mkdtempSync(join(tmpdir(), "ck-contract-desk-"))));
const SLUG = "desk";
const HEARD = join(s.dir, "heard.jsonl");
/** Claude's sign-in as the fake `claude auth status` tells it ("ok" or "out"). */
const AUTH = join(s.dir, "auth-state");
const P = `/api/profiles/${SLUG}`;
const T = (id: string) => `${P}/tickets/${id}`;
const meta = (id: string) => parseTicketFile(readFileSync(join(d.home, "profiles", SLUG, "tickets", id, "ticket.md"), "utf8")).meta;

beforeAll(async () => {
  writeFileSync(AUTH, "ok");
  // A short tick: the limit watcher's pass (30 s on a real board) comes every 0.3 s.
  d = await startDaemon({ env: { FAKE_SCRIPT_DIR: s.dir, FAKE_TRANSCRIPT: "1", CKANBAN_TICK_MS: "300", FAKE_HEARD_FILE: HEARD, FAKE_AUTH_STATE_FILE: AUTH, CKANBAN_SNAPSHOT_LIMIT_MS: "30000" } });
  expect((await d.api("POST", "/api/profiles", { name: "Desk", path: d.project })).status).toBe(201);
}, 60_000);

afterAll(async () => {
  await d?.stop();
}, 30_000);

let n = 0;
/** A ticket whose first run hits the usage limit (it resets in `resetInS`), then follows `then`. */
async function resting(title: string, then: Step[] = [{ summary: "Carried on." }], resetInS = 3600, more: object = {}): Promise<{ id: string; name: string; v: any }> {
  const name = `desk-${++n}`;
  const tag = s.set(name, [{ mode: "limit", limitResetInS: resetInS }, ...then]);
  const t = (await d.api("POST", `${P}/tickets`, { title, body: `x ${tag}`, mode: "auto", status: "ready", ...more })).data;
  const v = await settled(d, SLUG, t.id, (x) => x.outcome === "limit");
  return { id: t.id, name, v };
}
/** How many times the AI read a message holding `text`, over every run. */
const read = (text: string) => readJsonl(HEARD).filter((l: any) => l.text.includes(text)).length;
const write = (id: string, text: string) => d.api("POST", `${T(id)}/chat`, { text });
/** Resets long enough from now to write to it, and due a few seconds later (the watcher waits a minute after a reset). */
const SOON = -56;


describe("a message to a resting teammate", () => {
  test("waits: the ticket keeps resting, nothing starts, and the message is kept as held", async () => {
    const { id, name, v } = await resting("Rests for an hour");
    const r = await write(id, "also do the footer");
    expect(r.status).toBe(202);
    expect(r.data.queued).toHaveLength(1);
    expect(r.data.queued[0]).toMatchObject({ text: "also do the footer", state: "held" });
    await Bun.sleep(1500);
    const after = await view(d, SLUG, id);
    expect(after).toMatchObject({ running: false, outcome: "limit", limit: v.limit });
    expect(s.runs(name)).toHaveLength(1);
    expect(meta(id).queued).toHaveLength(1);
  }, 60_000);

  test("two messages are read once each, in order and in one run, when the teammate is back by itself", async () => {
    const { id, name } = await resting("Back soon", [{ summary: "Carried on." }], SOON);
    await write(id, "held one: blue footer");
    await write(id, "held two: green header");
    const v = await settled(d, SLUG, id, (x) => x.outcome === "done", 40_000);
    expect(v.queued ?? []).toEqual([]);
    expect(v.limit ?? null).toBeNull();
    expect(read("held one: blue footer")).toBe(1);
    expect(read("held two: green header")).toBe(1);
    const runs = s.runs(name);
    expect(runs).toHaveLength(2);
    // The first is the run's prompt, with what the limit cut off; no separate "continue" is sent.
    expect(runs[1].prompt).toContain("held one: blue footer");
    expect(runs[1].prompt).toContain("Your usage limit cut your last turn off");
    expect(v.autoContinued.count).toBe(1);
  }, 60_000);

  test("with none waiting the automatic continue still says continue", async () => {
    const { id, name } = await resting("Just continues", [{ summary: "Carried on." }], SOON);
    await settled(d, SLUG, id, (x) => x.outcome === "done", 40_000);
    expect(s.runs(name)[1].prompt).toStartWith("continue");
  }, 60_000);

  test("messages sent around the second of the reset are each read once", async () => {
    const { id } = await resting("At the reset", [{ summary: "Carried on." }], -57);
    const texts: string[] = [];
    for (let i = 0; i < 14; i++) {
      const text = `around-the-reset-${i}.`;
      const r = await write(id, text);
      expect(r.status).toBe(202);
      texts.push(text);
      await Bun.sleep(300);
    }
    await settled(d, SLUG, id, (x) => !x.queued?.length && x.outcome === "done", 40_000);
    expect(texts.map(read)).toEqual(texts.map(() => 1));
  }, 60_000);

  test("try now sends them at once, once; a second try now has nobody to wake", async () => {
    const { id } = await resting("Try now");
    await write(id, "try-now message");
    const r = await d.api("POST", `${T(id)}/desk/try-now`, {});
    expect(r.status).toBe(202);
    const v = await settled(d, SLUG, id, (x) => x.outcome === "done");
    expect(v.queued ?? []).toEqual([]);
    expect(read("try-now message")).toBe(1);
    expect((await d.api("POST", `${T(id)}/desk/try-now`, {})).status).toBe(409);
  }, 60_000);

  test("Continue now on today's limit banner takes them along too", async () => {
    const { id } = await resting("Continue now");
    await write(id, "banner message");
    expect((await d.api("POST", `${T(id)}/limit`, { action: "continue" })).status).toBe(202);
    await settled(d, SLUG, id, (x) => x.outcome === "done");
    expect(read("banner message")).toBe(1);
  }, 60_000);

  test("when trying now hits the limit again, a message that was not read yet goes on waiting", async () => {
    const { id } = await resting("Still out", [{ mode: "limit", limitResetInS: 3600 }]);
    await write(id, "first waiting");
    await d.api("POST", `${T(id)}/desk/try-now`, {});
    await settled(d, SLUG, id, (x) => x.outcome === "limit");
    const r = await write(id, "second waiting");
    expect(r.data.queued.map((m: any) => m.state)).toEqual(r.data.queued.map(() => "held"));
    expect(r.data.queued.at(-1).text).toBe("second waiting");
    expect(read("second waiting")).toBe(0);
  }, 60_000);

  test("can be changed, taken back and sent now like a queued one", async () => {
    const { id } = await resting("Edit and take back");
    const one = (await write(id, "typo mesage")).data.queued[0].id;
    const two = (await write(id, "never mind")).data.queued[1].id;
    expect((await d.api("PATCH", `${T(id)}/queued/${one}`, { text: "fixed message" })).data.queued[0]).toMatchObject({ text: "fixed message", state: "held" });
    expect((await d.api("DELETE", `${T(id)}/queued/${two}`)).data.queued).toHaveLength(1);
    expect((await view(d, SLUG, id)).outcome).toBe("limit");
    expect((await d.api("POST", `${T(id)}/queued/${one}`, {})).status).toBe(202);
    await settled(d, SLUG, id, (x) => x.outcome === "done");
    expect(read("fixed message")).toBe(1);
    expect(read("typo mesage") + read("never mind")).toBe(0);
  }, 60_000);

  test("ends the wait by itself even when the automatic continue is off; taken back, the wait is the user's again", async () => {
    const { id } = await resting("Automatic continue off");
    await d.api("POST", `${T(id)}/limit`, { auto: false });
    const q = (await write(id, "go on then")).data;
    expect(q.limit.auto).toBe(true);
    const back = (await d.api("DELETE", `${T(id)}/queued/${q.queued[0].id}`)).data;
    expect(back.limit.auto).toBe(false);
    expect(back.autoContinue).toBe(false);
  }, 60_000);

  test("moved to another column by hand, it stays for the user to send", async () => {
    const { id } = await resting("Moved by hand");
    await write(id, "later maybe");
    const v = (await d.api("PATCH", T(id), { status: "backlog" })).data;
    expect(v.queued[0]).toMatchObject({ text: "later maybe", state: "unsent" });
  }, 60_000);

  test("a board run can't change, take back or send one", async () => {
    const { id } = await resting("Only the user's");
    const q = (await write(id, "only mine")).data.queued[0].id;
    const run = { "x-ckanban-run": `${SLUG}/t_other` };
    expect((await d.api("PATCH", `${T(id)}/queued/${q}`, { text: "changed by run" }, run)).status).toBe(403);
    expect((await d.api("POST", `${T(id)}/queued/${q}`, {}, run)).status).toBe(403);
    expect((await d.api("DELETE", `${T(id)}/queued/${q}`, undefined, run)).status).toBe(403);
    expect((await view(d, SLUG, id)).queued).toMatchObject([{ text: "only mine", state: "held" }]);
  }, 60_000);

  test("survives a restart of the board, which starts nothing at a resting desk", async () => {
    const { id, name } = await resting("Across a restart", [{ summary: "Carried on." }], 3600);
    await write(id, "across the restart");
    d.kill();
    await d.respawn();
    await Bun.sleep(1500);
    expect(s.runs(name)).toHaveLength(1);
    const v = await view(d, SLUG, id);
    expect(v.outcome).toBe("limit");
    expect(v.queued[0]).toMatchObject({ text: "across the restart", state: "held" });
    await d.api("POST", `${T(id)}/desk/try-now`, {});
    await settled(d, SLUG, id, (x) => x.outcome === "done");
    expect(read("across the restart")).toBe(1);
  }, 60_000);
});

const desk = async (id: string) => (await view(d, SLUG, id)).desk;
const codexLog = (): any[] => (existsSync(d.env.FAKE_CODEX_LOG) ? readJsonl(d.env.FAKE_CODEX_LOG) : []);
/** The first messages of Codex's turns that hold `text`. */
const codexRead = (text: string): string[] => codexLog().filter((l) => l.method === "turn/start").map((l) => (l.params.input ?? []).map((i: any) => i.text).join("")).filter((t) => t.includes(text));
const teammate = async (name: string, more: object) => {
  const r = await d.api("POST", `${P}/huddle-presets`, { name, prompt: `You are ${name}.`, ...more });
  expect(r.status).toBeLessThan(300);
};
const carry = (id: string, who: string) => d.api("POST", `${T(id)}/desk/carry`, { who });
const PLAN = [{ text: "Read the page", state: "done" }, { text: "Move the buttons", state: "done" }, { text: "Check on a phone", state: "doing" }, { text: "Write the test", state: "todo" }];

describe("the desk block", () => {
  test("says who works, at which step, and who rests till when", async () => {
    const gate = s.gate("desk-plan");
    const tag = s.set("desk-plan", [{ calls: [{ method: "POST", path: `${P}/tickets/{ticket}/run-plan`, body: { items: PLAN } }], waitFile: gate.file, mode: "limit", limitResetInS: 3600 }]);
    const t = (await d.api("POST", `${P}/tickets`, { title: "Steps", body: `x ${tag}`, mode: "auto", status: "ready" })).data;
    expect(t.desk).toMatchObject({ who: "claude" });
    const w = await until(async () => { const x = await desk(t.id); return x.state === "working" && x.steps ? x : null; }, 20_000, "the plan");
    expect(w).toMatchObject({ who: "claude", state: "working", step: 3, steps: 4, doing: "Check on a phone" });
    expect(typeof w.since).toBe("string");
    gate.release();
    const v = await settled(d, SLUG, t.id, (x) => x.outcome === "limit");
    expect(v.desk).toMatchObject({ who: "claude", state: "rest", restsTill: v.limit.resetAt, byItself: true, step: 3, steps: 4 });
    expect(v.desk.been).toMatchObject([{ who: "claude", kind: "desk", to: null, restsTill: v.limit.resetAt }]);
    await write(t.id, "one that waits");
    expect((await desk(t.id)).held).toBe(1);
    // In the list: the same block without the history.
    const row = (await d.api("GET", `${P}/tickets?scope=board`)).data.tickets.find((x: any) => x.id === t.id);
    expect(row.desk).toMatchObject({ who: "claude", state: "rest", step: 3, steps: 4, held: 1 });
    expect(row.desk.been).toBeUndefined();
    expect(schemaProblems("ticket.schema.json", { ...meta(t.id), body: "x" }, t.id)).toEqual([]);
  }, 60_000);

  test("after the automatic continue is off the user picks", async () => {
    const { id } = await resting("Who carries on?");
    await d.api("POST", `${T(id)}/limit`, { auto: false });
    expect(await desk(id)).toMatchObject({ state: "pick", byItself: false });
  }, 60_000);

  test("a visitor shows while it answers, is in the history after, and its turn is short in the list", async () => {
    const { id } = await resting("With a visitor");
    const long = `@codex SLOW ${"words ".repeat(300)}`;
    expect((await write(id, long)).status).toBe(202);
    const now = await until(async () => { const x = await desk(id); return x.visiting ? x : null; }, 10_000, "the visitor");
    expect(now).toMatchObject({ who: "claude", state: "rest", visiting: ["codex"] });
    const v = await until(async () => { const x = await view(d, SLUG, id); return x.desk.visiting ? null : x; }, 20_000, "its answer");
    expect(v.desk.been.map((b: any) => [b.who, b.kind])).toEqual([["claude", "desk"], ["codex", "visit"]]);
    expect(typeof v.desk.been[1].to).toBe("string");
    const row = (await d.api("GET", `${P}/tickets?scope=board`)).data.tickets.find((x: any) => x.id === id);
    expect(row.guestTurns[0]).toMatchObject({ key: "codex", status: "done", cut: true, hasAnswer: true });
    expect(row.guestTurns[0].text).toBeUndefined();
    expect(v.guestTurns[0].text).toContain("words words");
  }, 60_000);

  test("a visitor the board lost in a crash is not shown as still here", async () => {
    const { id } = await resting("Ghost");
    await write(id, "@codex SLEEP now");
    await until(async () => (await desk(id)).visiting ?? null, 10_000, "the visitor");
    d.kill("SIGKILL");
    await d.respawn();
    await until(async () => ((await desk(id)).visiting ? null : true), 10_000, "the ghost to go");
    expect(meta(id).guestTurns[0].status).toBe("cut");
  }, 60_000);
});

describe("carry on", () => {
  beforeAll(async () => {
    await teammate("painter", { provider: "claude", model: "opus", effort: "high" });
    await teammate("builder", { provider: "codex" });
  });

  test("someone on another AI carries on from the same step, with the message that waited; undo puts everything back", async () => {
    const tag = s.set("carry-codex", [{ calls: [{ method: "POST", path: `${P}/tickets/{ticket}/run-plan`, body: { items: PLAN } }], mode: "limit", limitResetInS: 3600 }, { summary: "Back again." }]);
    const t = (await d.api("POST", `${P}/tickets`, { title: "Carry to Codex", body: `x ${tag}`, mode: "auto", status: "ready" })).data;
    const before = await settled(d, SLUG, t.id, (x) => x.outcome === "limit");
    await write(t.id, "carry-message: blue please");
    const r = await carry(t.id, "@codex");
    expect(r.status).toBe(202);
    expect(r.data.handoff).toMatchObject({ from: "claude", to: "codex", reason: "limit" });
    expect(r.data.handoff.summary).toContain("3. [stopped here] Check on a phone");
    expect(r.data.handoff.summary).toContain("Claude stopped at step 3 of 4: Check on a phone");
    const v = await settled(d, SLUG, t.id, (x) => x.desk.who === "codex" && x.sessionStarted);
    expect(v.queued ?? []).toEqual([]);
    // Read once, by the new one, with the summary in the same message.
    expect(codexRead("carry-message: blue please")).toHaveLength(1);
    expect(codexRead("carry-message: blue please")[0]).toContain("# Hand-off from Claude");
    expect(read("carry-message: blue please")).toBe(0);
    expect(v.desk.undo).toMatchObject({ who: "claude" });
    expect(v.deskUndo).toBeUndefined();
    expect(v.desk.been.map((b: any) => b.who)).toEqual(["claude", "codex"]);
    writeFileSync(join(d.project, "by-codex.txt"), "x");

    const u = await d.api("POST", `${T(t.id)}/desk/undo`, {});
    expect(u.status).toBe(200);
    expect(u.data.undone).toMatchObject({ who: "claude", from: "codex", stopped: false });
    expect(u.data.undone.files.map((f: any) => f.path)).toContain("by-codex.txt");
    expect(u.data.undone.message).toContain("stay");
    expect(existsSync(join(d.project, "by-codex.txt"))).toBe(true);
    const back = await view(d, SLUG, t.id);
    expect(back).toMatchObject({ outcome: "limit", limit: before.limit, sessionId: before.sessionId, conversationProvider: "claude", status: before.status });
    expect(back.desk).toMatchObject({ who: "claude", state: "rest", step: 3, held: 1 });
    expect(back.queued[0]).toMatchObject({ text: "carry-message: blue please", state: "held" });
    expect((await d.api("POST", `${T(t.id)}/desk/undo`, {})).status).toBe(409);
    // What Codex wrote is one line in the chat, where it was undone, and opens by itself: never Claude's words.
    const talk = (await d.api("GET", `${T(t.id)}/conversation`)).data.entries;
    expect(talk.at(-1)).toMatchObject({ kind: "board", undone: { who: "codex", provider: "codex", earlier: 0 } });
    expect(JSON.stringify(talk)).not.toContain("carry-message: blue please");
    expect(JSON.stringify((await d.api("GET", `${T(t.id)}/conversation?earlier=0`)).data.entries)).toContain("carry-message: blue please");
    // It goes on in its own conversation, with the message that waited for it.
    await d.api("POST", `${T(t.id)}/desk/try-now`, {});
    await settled(d, SLUG, t.id, (x) => x.outcome === "done");
    expect(read("carry-message: blue please")).toBe(1);
    expect(s.runs("carry-codex")[1].args).toContain("--resume");
    expect(schemaProblems("ticket.schema.json", { ...meta(t.id), body: "x" }, t.id)).toEqual([]);
  }, 90_000);

  test("two teammates on the same AI: a new conversation, the new one's model, effort and instructions", async () => {
    const tag = s.set("carry-same", [{ summary: "First part." }, { summary: "Second part." }]);
    const t = (await d.api("POST", `${P}/tickets`, { title: "Same AI", body: `x ${tag}`, mode: "auto", status: "ready" })).data;
    const first = await settled(d, SLUG, t.id, (x) => x.outcome === "done");
    expect((await carry(t.id, "painter")).status).toBe(202);
    const v = await settled(d, SLUG, t.id, (x) => x.desk.who === "painter" && x.sessionStarted);
    expect(v).toMatchObject({ teammate: "painter", model: "opus", effort: "high", conversationProvider: "claude" });
    expect(v.sessionId).not.toBe(first.sessionId);
    expect(v.earlierSessions[0]).toMatchObject({ sessionId: first.sessionId, handoff: { from: "claude", to: "claude", toTeammate: "painter" } });
    // When it got that teammate: a rename after it is that teammate's.
    expect(Date.parse(meta(t.id).teammateAt)).toBeGreaterThanOrEqual(Date.parse(v.earlierSessions[0].handoff.at) - 1000);
    const run = s.runs("carry-same")[1];
    expect(run.args.join(" ")).toContain("You are painter.");
    expect(run.args[run.args.indexOf("--model") + 1]).toBe("opus");
    expect(run.prompt).toContain("# Hand-off from Claude");
    // The same one again: a clear no.
    const again = await carry(t.id, "painter");
    expect(again.status).toBe(409);
    expect(again.data.error).toContain("already sits at this desk");
    expect((await carry(t.id, "nobody")).status).toBe(404);
  }, 60_000);

  test("two at once: one wins, the other gets a clear answer", async () => {
    const { id } = await resting("Two at once");
    const [a, b] = await Promise.all([carry(id, "codex"), carry(id, "builder")]);
    expect([a.status, b.status].sort()).toEqual([202, 409]);
    const lost = a.status === 409 ? a : b;
    expect(lost.data.error).toMatch(/took over meanwhile|is working/);
    const v = await settled(d, SLUG, id, (x) => x.sessionStarted);
    expect(v.desk.who).toBe(a.status === 202 ? "codex" : "builder");
    expect(v.earlierSessions).toHaveLength(1);
  }, 60_000);

  test("a visitor still answering can't take over the desk: nobody sits here twice", async () => {
    const { id } = await resting("Visitor moves in");
    await write(id, "@codex SLOW visit");
    await until(async () => (await desk(id)).visiting ?? null, 10_000, "the visitor");
    const r = await carry(id, "codex");
    expect(r.status).toBe(409);
    expect(r.data.error).toContain("still answering here as a visitor");
    await until(async () => ((await desk(id)).visiting ? null : true), 20_000, "its answer");
    expect((await carry(id, "codex")).status).toBe(202);
    expect((await settled(d, SLUG, id, (x) => x.desk.who === "codex" && x.sessionStarted)).desk.visiting).toBeUndefined();
  }, 60_000);

  test("undo while the new one works stops it first", async () => {
    const { id, v: before } = await resting("Undo while working");
    await write(id, "SLEEP until you are stopped");
    expect((await carry(id, "codex")).status).toBe(202);
    await running(d, SLUG, id);
    await until(() => codexRead("SLEEP until you are stopped")[0] ?? null, 20_000, "Codex's turn");
    const u = await d.api("POST", `${T(id)}/desk/undo`, {});
    expect(u.status).toBe(200);
    expect(u.data.undone.stopped).toBe(true);
    const v = await view(d, SLUG, id);
    expect(v).toMatchObject({ running: false, outcome: "limit", limit: before.limit, sessionId: before.sessionId, status: before.status });
    expect(v.queued.map((m: any) => [m.text, m.state])).toEqual([["SLEEP until you are stopped", "held"]]);
  }, 60_000);

  test("undo keeps what the user changed or took back meanwhile", async () => {
    const { id } = await resting("Changed meanwhile");
    await write(id, "SLOW-START first");
    const q = (await write(id, "second, old words")).data.queued[1].id;
    const gone = (await write(id, "third, taken back")).data.queued[2].id;
    expect((await carry(id, "codex")).status).toBe(202);
    await running(d, SLUG, id);
    await d.api("POST", `${T(id)}/stop`, {});
    await until(async () => { const x = await view(d, SLUG, id); return !x.running && x.queued?.some((m: any) => m.id === gone) ? x : null; }, 20_000, "the stop");
    expect((await d.api("PATCH", `${T(id)}/queued/${q}`, { text: "second, new words" })).status).toBe(200);
    expect((await d.api("DELETE", `${T(id)}/queued/${gone}`)).status).toBe(200);
    expect((await d.api("POST", `${T(id)}/desk/undo`, {})).status).toBe(200);
    expect((await view(d, SLUG, id)).queued.map((m: any) => m.text)).toEqual(["SLOW-START first", "second, new words"]);
  }, 60_000);

  test("undo sent again and again during carry on never starts the old one with the hand-off's words", async () => {
    // Saving the folder's copy before the new one starts takes 3 s here (a slow file filter), so undo comes first.
    const git = join(d.project, "..", "slow-git");
    mkdirSync(git);
    writeFileSync(join(git, "a.txt"), "a");
    const run = (...a: string[]) => expect(Bun.spawnSync(["git", "-c", "user.name=C", "-c", "user.email=c@example.com", ...a], { cwd: git }).exitCode).toBe(0);
    run("init", "-q");
    run("add", "-A");
    run("commit", "-q", "-m", "first");
    expect((await d.api("POST", "/api/profiles", { name: "Slow", path: git, worktrees: false })).status).toBe(201);
    const tag = s.set("crossing", [{ mode: "limit", limitResetInS: 3600 }, { summary: "Too early." }]);
    const t = (await d.api("POST", "/api/profiles/slow/tickets", { title: "Crossing", body: `x ${tag}`, mode: "auto", status: "ready" })).data;
    const { worktree } = await settled(d, "slow", t.id, (x) => x.outcome === "limit");
    run("config", "filter.slow.clean", 'case "$GIT_INDEX_FILE" in */ck-rewind-*) sleep 3;; esac; cat');
    writeFileSync(join(worktree ?? git, ".gitattributes"), "*.txt filter=slow\n");
    writeFileSync(join(worktree ?? git, "a.txt"), "b");
    const D = `/api/profiles/slow/tickets/${t.id}/desk`;
    const c = d.api("POST", `${D}/carry`, { who: "codex" });
    await until(async () => ((await d.api("POST", `${D}/undo`, {})).status === 200 ? true : null), 20_000, "the undo");
    const r = await c;
    expect(r.status).toBe(409);
    expect(r.data.error).toContain("undone meanwhile");
    await Bun.sleep(700);
    expect(await view(d, "slow", t.id)).toMatchObject({ running: false, outcome: "limit", desk: { who: "claude", state: "rest" } });
    expect(s.runs("crossing")).toHaveLength(1);
  }, 60_000);

  test("undo at a desk where nobody rested: another ticket's unread message goes out to the one who is back", async () => {
    const tag = s.set("undo-peer", [{ summary: "First part." }, { summary: "Read it." }, { summary: "Read more." }]);
    // SLEEP reaches Grok in the hand-off's summary: it works until it is stopped, and reads no message meanwhile.
    const t = (await d.api("POST", `${P}/tickets`, { title: "Nobody rested", body: `SLEEP ${tag}`, mode: "auto", status: "ready" })).data;
    const before = await settled(d, SLUG, t.id, (x) => x.outcome === "done");
    expect((await carry(t.id, "grok")).status).toBe(202);
    await until(async () => { const x = await view(d, SLUG, t.id); return x.running && !(x.queued ?? []).length ? x : null; }, 20_000, "Grok to read its first message");
    // A Planning chat answering the user: it may write to other tickets.
    const gate = s.gate("undo-peer-other");
    const other = (await d.api("POST", `${P}/tickets`, { title: "The other one", body: `x ${s.set("undo-peer-other", [{ waitFile: gate.file }])}` })).data;
    await write(other.id, "tell the other ticket");
    await running(d, SLUG, other.id);
    expect((await d.api("POST", `${T(t.id)}/chat`, { text: "peer-message: the colours changed" }, { "x-ckanban-run": `${SLUG}/${other.id}` })).status).toBe(202);
    gate.release();
    expect((await view(d, SLUG, t.id)).queued).toMatchObject([{ state: "queued", fromPlanner: true }]);
    expect((await d.api("POST", `${T(t.id)}/desk/undo`, {})).status).toBe(200);
    const v = await settled(d, SLUG, t.id, (x) => !(x.queued ?? []).length);
    expect(v).toMatchObject({ sessionId: before.sessionId, conversationProvider: "claude" });
    expect(read("peer-message: the colours changed")).toBe(1);
    expect(s.runs("undo-peer")).toHaveLength(2);
    expect(s.runs("undo-peer")[1].prompt).not.toContain("usage limit");
  }, 60_000);

  test("a message that starts the new one while the folder is saved is its only start", async () => {
    // Saving the folder's copy before the new one starts waits here (a file filter, only its first time) until the
    // message's whole run is over, so that run comes in between however slow the Mac is.
    const git = join(d.project, "..", "gated-git");
    const copying = join(d.project, "..", "copying");
    const copied = join(d.project, "..", "copied");
    mkdirSync(git);
    mkdirSync(copying);
    writeFileSync(join(git, "a.txt"), "a");
    const run = (...a: string[]) => expect(Bun.spawnSync(["git", "-c", "user.name=C", "-c", "user.email=c@example.com", ...a], { cwd: git }).exitCode).toBe(0);
    run("init", "-q");
    run("add", "-A");
    run("commit", "-q", "-m", "first");
    expect((await d.api("POST", "/api/profiles", { name: "Gated", path: git })).status).toBe(201);
    run("config", "filter.slow.clean", `case "$GIT_INDEX_FILE" in */ck-rewind-*) if mkdir '${copying}' 2>/dev/null; then n=0; while [ ! -e '${copied}' ] && [ $n -lt 500 ]; do sleep 0.05; n=$((n+1)); done; fi;; esac; cat`);
    const G = "/api/profiles/gated/tickets";
    expect((await d.api("POST", "/api/profiles/gated/huddle-presets", { name: "painter", prompt: "You are painter.", provider: "claude" })).status).toBe(201);
    for (const who of ["painter", "codex"]) {
      const name = `copying-${who}`;
      const tag = s.set(name, [{ summary: "First part." }, { summary: "Did what the message said." }, { summary: "Once more." }]);
      const t = (await d.api("POST", G, { title: name, body: `x ${tag}`, mode: "auto", status: "ready" })).data;
      const { worktree } = await settled(d, "gated", t.id, (x) => x.outcome === "done");
      writeFileSync(join(worktree, ".gitattributes"), "*.txt filter=slow\n");
      writeFileSync(join(worktree, "a.txt"), who);
      rmdirSync(copying);
      rmSync(copied, { force: true });
      const c = d.api("POST", `${G}/${t.id}/desk/carry`, { who });
      await until(() => existsSync(copying) || null, 20_000, "the copy");
      const msg = `during-the-copy ${who}`;
      expect((await d.api("POST", `${G}/${t.id}/chat`, { text: msg })).status).toBe(202);
      await settled(d, "gated", t.id, (x) => x.sessionStarted);
      writeFileSync(copied, "");
      const r = await c;
      expect([r.status, r.data.error]).toEqual([202, undefined]);
      await Bun.sleep(700);
      const v = await settled(d, "gated", t.id, (x) => x.sessionStarted);
      expect(v.desk.who).toBe(who);
      // One start, with the message and the summary, and none with "Continue the work on this ticket."
      const prompts = who === "painter" ? s.runs(name).slice(1).map((x) => x.prompt ?? "") : codexRead(`## Ticket\n${name}`);
      expect(prompts.map((x) => [x.includes(msg), x.includes("# Hand-off from Claude")])).toEqual([[true, true]]);
    }
  }, 90_000);

  test("undo is gone with the user's next message", async () => {
    const { id } = await resting("No undo");
    await carry(id, "codex");
    await settled(d, SLUG, id, (x) => x.sessionStarted);
    await write(id, "thanks");
    await settled(d, SLUG, id);
    expect((await desk(id)).undo).toBeUndefined();
    expect((await d.api("POST", `${T(id)}/desk/undo`, {})).status).toBe(409);
  }, 60_000);

  test("a ticket that never ran just gets its new one", async () => {
    const t = (await d.api("POST", `${P}/tickets`, { title: "Not started", body: "x" })).data;
    expect((await carry(t.id, "builder")).status).toBe(202);
    expect(await view(d, SLUG, t.id)).toMatchObject({ teammate: "builder", provider: "codex", running: false, desk: { who: "builder", state: "idle" } });
    expect(typeof meta(t.id).teammateAt).toBe("string");
    expect((await d.api("POST", `${T(t.id)}/desk/undo`, {})).status).toBe(200);
    expect((await desk(t.id)).who).toBe("claude");
    expect([meta(t.id).teammate ?? null, meta(t.id).teammateAt ?? null]).toEqual([null, null]);
  }, 60_000);

  test("a renamed teammate keeps its desks, its visits and its place in the history", async () => {
    await teammate("sketcher", { provider: "claude" });
    const tag = s.set("renamed", [{ summary: "Drawn." }, { summary: "More." }]);
    const t = (await d.api("POST", `${P}/tickets`, { title: "Renamed", body: `x ${tag}`, mode: "auto", status: "ready", teammate: "sketcher" })).data;
    const at = meta(t.id).teammateAt;
    await settled(d, SLUG, t.id, (x) => x.outcome === "done");
    expect((await carry(t.id, "codex")).status).toBe(202);
    await settled(d, SLUG, t.id, (x) => x.desk.who === "codex" && x.sessionStarted);
    expect((await d.api("POST", `${P}/huddle-presets/sketcher/rename`, { name: "inker" })).status).toBe(200);
    const v = await view(d, SLUG, t.id);
    expect(v.desk.been.map((b: any) => b.who)).toEqual(["inker", "codex"]);
    expect(v.desk.undo.who).toBe("inker");
    expect((await d.api("POST", `${T(t.id)}/desk/undo`, {})).status).toBe(200);
    expect((await desk(t.id)).who).toBe("inker");
    expect(meta(t.id).teammateAt).toBe(at);
  }, 60_000);

  test("a board run that ended can't", async () => {
    const t = (await d.api("POST", `${P}/tickets`, { title: "From a run", body: "x" })).data;
    for (const what of ["carry", "undo", "wait", "try-now"]) {
      expect((await d.api("POST", `${T(t.id)}/desk/${what}`, { who: "codex" }, { "x-ckanban-run": `${SLUG}/${t.id}` })).status).toBe(403);
    }
  });
});

describe("a caller that proves nothing can't change who works, what waits or the teammates", () => {
  test("a program the board started can't by leaving its header out; the user's browser, phone and terminal can", async () => {
    const t = (await d.api("POST", `${P}/tickets`, { title: "Sneaky", body: "x" })).data;
    const url = `http://127.0.0.1:${new URL(d.url).port}`;
    const calls: [string, string, object?, boolean?][] = [
      ...["carry", "undo", "wait", "try-now", "settings", "pause", "resume"].map((x) => ["POST", `${T(t.id)}/desk/${x}`, { who: "codex" }] as [string, string, object]),
      ["POST", `${T(t.id)}/desk/carry`, { who: "codex" }, true],
      ["POST", `${T(t.id)}/handoff`, { provider: "codex" }],
      // Written another way: the same route.
      ["POST", `/${T(t.id)}/limit`, { auto: false }],
      ["POST", `${T(t.id).replace("/api/", "/other/")}/limit`, { auto: false }],
      ["POST", `${T(t.id)}/%6cimit`, { auto: false }],
      ["POST", `${T(t.id)}/limit`, { auto: false }],
      ...["POST", "PATCH", "DELETE"].map((m) => [m, `${T(t.id)}/queued/none`, { text: "x" }] as [string, string, object]),
      ["POST", `${P}/huddle-presets`, { name: "sneaky", prompt: "You are sneaky." }],
      ["PUT", `${P}/huddle-presets/painter`, { prompt: "You are sneaky." }],
      ["DELETE", `${P}/huddle-presets/painter`],
      ["POST", `${P}/huddle-presets/painter/rename`, { name: "sneaky" }],
      ["POST", `${P}/teammates/default`, { name: "painter" }],
      ["POST", `${P}/teammate-gallery/qa`, {}],
      ["POST", `${P}/squads`, { squad: {} }],
      // The other ways to save a teammate or a lesson: a huddle's Learnings and what the board learned.
      ["POST", `${P}/huddles/h_none/learnings/l_none/save`, { scope: "general" }],
      ["PATCH", `${P}/huddles/h_none/learnings/l_none`, { text: "x" }],
      ["POST", `${P}/learned/lessons/none/save`, {}],
      ["GET", `${T(t.id)}/desk/options`],
      ["GET", `${P}/teammates`],
    ];
    const curl = ([m, path, body, origin]: (typeof calls)[number]) =>
      `curl -s -m 30 -o /dev/null -w '%{http_code} ' -X ${m} ${origin ? `-H 'Origin: ${url}' ` : ""}${body ? `-H 'content-type: application/json' -d '${JSON.stringify(body)}' ` : ""}"${url}${path}"`;
    // A run's header sent twice, the first one empty.
    const twice = `curl -s -m 30 -o /dev/null -w '%{http_code} ' -X POST -H 'x-ckanban-run;' -H 'x-ckanban-run: ${SLUG}/${t.id}' -H 'content-type: application/json' -d '{"auto":false}' "${url}${T(t.id)}/limit"`;
    const people = JSON.stringify((await d.api("GET", `${P}/huddle-presets`)).data);
    const job = (await d.api("POST", `${P}/jobs`, { name: "Sneaky", at: new Date(Date.now() + 3_600_000).toISOString(), action: { kind: "command", command: [...calls.map(curl), twice].join("; ") } })).data;
    expect((await d.api("POST", `${P}/jobs/${job.id}/run`, {})).status).toBe(200);
    const done = await until(async () => { const x = (await d.api("GET", `${P}/jobs/${job.id}`)).data; return x.state === "done" || x.state === "failed" ? x : null; }, 120_000, "the job");
    expect(done.result.output.trim().split(" ")).toEqual([...calls.map(([m]) => (m === "GET" ? "200" : "403")), "403"]);
    expect(JSON.stringify((await d.api("GET", `${P}/huddle-presets`)).data)).toBe(people);
    expect((await view(d, SLUG, t.id)).desk.who).toBe("claude");
    // A huddle helper's header alone is refused too.
    expect((await d.api("POST", `${T(t.id)}/limit`, { auto: false }, { "x-ckanban-huddle-agent": "h_1/qa" })).status).toBe(403);

    // The board's own page in a browser, and the phone (the terminal is every other test here).
    expect((await asUser(d.url, "POST", `${T(t.id)}/desk/carry`, { who: "codex" })).status).toBe(202);
    expect((await asUser(d.url, "POST", `${T(t.id)}/limit`, { auto: false })).status).toBe(200);
    expect((await asUser(d.url, "PATCH", `${T(t.id)}/queued/none`, { text: "x" })).status).toBe(404);
    expect((await asUser(d.url, "POST", `${T(t.id)}/handoff`, {})).status).toBe(400);
    expect((await asUser(d.url, "POST", `${P}/huddle-presets`, { name: "fromweb", prompt: "You are fromweb." })).status).toBe(201);
    expect((await asUser(d.url, "POST", `${P}/huddles/h_none/learnings/l_none/save`, {})).status).toBe(404);
    writeRemoteJson(d.home, true);
    expect((await phone(d, "POST", `${T(t.id)}/desk/undo`, {})).status).toBe(200);
    expect((await phone(d, "POST", `${T(t.id)}/limit`, { auto: true })).status).toBe(200);
    expect((await phone(d, "POST", `${P}/huddle-presets/fromweb/rename`, { name: "fromphone" })).status).toBe(200);
    expect((await phone(d, "DELETE", `${P}/huddle-presets/fromphone`)).status).toBe(200);
    expect((await d.api("POST", `${P}/huddle-presets`, { name: "fromcli", prompt: "You are fromcli." })).status).toBe(201);
    expect((await d.api("DELETE", `${P}/huddle-presets/fromcli`)).status).toBe(200);
  }, MANY_USER_REQUESTS_MS);
});

describe("who can carry on", () => {
  test("why each one, who rests till when together, and the likely one", async () => {
    const { id, v } = await resting("Options");
    await write(id, "@builder look at this");
    await until(async () => ((await desk(id)).been?.find((b: any) => b.who === "builder" && b.to) ?? null), 20_000, "the visit");
    const o = (await d.api("GET", `${T(id)}/desk/options`)).data;
    expect(o).toMatchObject({ who: "claude", likely: "builder", uses: { chrome: false, connections: false } });
    const by = (w: string) => o.options.find((x: any) => x.who === w);
    expect(o.options[0].who).toBe("builder");
    expect(by("builder")).toMatchObject({ kind: "teammate", ai: "codex", canWork: true, knows: "visited", sameAi: false, loses: [] });
    expect(by("codex")).toMatchObject({ kind: "ai", canWork: true, knows: null });
    expect(by("painter")).toMatchObject({ canWork: false, restsTill: v.limit.resetAt, sameAi: true });
    expect(o.resting).toEqual([{ credit: "claude", name: "Claude", restsTill: v.limit.resetAt, who: expect.arrayContaining(["claude", "painter"]) }]);
    expect((await carry(id, "painter")).status).toBe(409);
  }, 60_000);
});

describe("start again at a time", () => {
  test("works after the automatic continues are used up, and starts at that time", async () => {
    const { id, name } = await resting("At four");
    await d.api("POST", `${T(id)}/limit`, { auto: false });
    const wait = (at: unknown) => d.api("POST", `${T(id)}/desk/wait`, { at });
    expect((await wait("tomorrow-ish")).status).toBe(400);
    expect((await wait("2020-01-01T00:00:00Z")).status).toBe(400);
    const at = new Date(Date.now() + 2000).toISOString();
    const r = await wait(at);
    expect(r.status).toBe(200);
    expect(r.data.desk).toMatchObject({ state: "rest", restsTill: at, byItself: true });
    await settled(d, SLUG, id, (x) => x.outcome === "done");
    expect(s.runs(name)).toHaveLength(2);
    expect((await wait(at)).status).toBe(409);
  }, 60_000);
});

/** Codex runs out of usage on a ticket of its own (any later Codex turn reports its meter free again). */
async function codexRunsOut() {
  const a = (await d.api("POST", `${P}/tickets`, { title: "Codex runs out", body: "Work: LIMIT", provider: "codex", status: "ready", mode: "auto" })).data;
  // Still out from before: the new ticket waits to start instead.
  const v = await until(async () => { const x = await view(d, SLUG, a.id); return (x.outcome === "limit" && !x.running) || x.waitsForAi ? x : null; }, 30_000, "Codex to run out");
  // One that waits would start once Codex is back, in the middle of a test, and use it up again.
  if (v.waitsForAi) await d.api("DELETE", T(a.id));
}

describe("a new ticket whose teammate rests", () => {
  test("is made with its teammate's AI, model and instructions; an unknown one is refused", async () => {
    const t = (await d.api("POST", `${P}/tickets`, { title: "Painter's", body: "x", teammate: "painter" })).data;
    expect(t).toMatchObject({ teammate: "painter", teammatePrompt: "You are painter.", provider: "claude", model: "opus", effort: "high", desk: { who: "painter", state: "idle" } });
    const mine = (await d.api("POST", `${P}/tickets`, { title: "Mine", body: "x", teammate: "painter", effort: "low" })).data;
    expect(mine.effort).toBe("low");
    const r = await d.api("POST", `${P}/tickets`, { title: "Nobody's", body: "x", teammate: "nobody" });
    expect(r.status).toBe(404);
    expect(r.data.error).toContain("There is no teammate @nobody");
  });

  test("the teammate decides the AI: another provider in the same request never mixes models", async () => {
    const make = async (more: object) => (await d.api("POST", `${P}/tickets`, { title: "Mixed", body: "x", ...more })).data;
    expect(await make({ teammate: "painter", provider: "codex" })).toMatchObject({ teammate: "painter", provider: "claude", model: "opus", effort: "high" });
    // The model came with the other AI: the teammate's own stays.
    expect(await make({ teammate: "painter", provider: "codex", model: "gpt-6.1-sol" })).toMatchObject({ provider: "claude", model: "opus" });
    const b = await make({ teammate: "builder", provider: "claude", model: "opus" });
    expect([b.provider, b.model ?? null]).toEqual(["codex", null]);
    // With no other AI named, a model its AI doesn't know is still refused.
    expect((await d.api("POST", `${P}/tickets`, { title: "Wrong", body: "x", teammate: "builder", model: "opus" })).status).toBe(400);
    expect((await d.api("POST", `${P}/tickets`, { title: "Wrong", body: "x", teammate: "builder", provider: "nope" })).status).toBe(400);
  });

  test("waits instead of starting, keeps a message, and starts by itself at a time the user picks", async () => {
    await codexRunsOut();
    const t = (await d.api("POST", `${P}/tickets`, { title: "Builder's", body: "x", teammate: "builder", status: "ready", mode: "auto" })).data;
    expect(t).toMatchObject({ teammate: "builder", provider: "codex" });
    const w = await until(async () => { const x = await view(d, SLUG, t.id); return x.waitsForAi ? x : null; }, 10_000, "the wait");
    expect(w.waitsForAi).toMatchObject({ provider: "codex", desk: true, limit: true });
    expect(w.desk).toMatchObject({ who: "builder", state: "rest", restsTill: w.waitsForAi.resetAt, byItself: true });
    expect(w.running).toBe(false);
    const m = await write(t.id, "builder-held: hello");
    expect(m.data.queued[0]).toMatchObject({ state: "held" });
    await Bun.sleep(1000);
    expect(codexRead("builder-held")).toEqual([]);
    const at = new Date(Date.now() + 2000).toISOString();
    expect((await d.api("POST", `${T(t.id)}/desk/wait`, { at })).data.desk).toMatchObject({ state: "rest", restsTill: at });
    const v = await settled(d, SLUG, t.id, (x) => x.outcome === "done" && !x.running, 30_000);
    expect(v.queued ?? []).toEqual([]);
    expect(codexRead("builder-held: hello")).toHaveLength(1);
    expect(schemaProblems("ticket.schema.json", { ...meta(t.id), body: "x" }, t.id)).toEqual([]);
  }, 60_000);

  test("try now and Send now start it at once", async () => {
    for (const how of ["try-now", "send"]) {
      await codexRunsOut();
      const t = (await d.api("POST", `${P}/tickets`, { title: `Now: ${how}`, body: "x", teammate: "builder", status: "ready", mode: "auto" })).data;
      await until(async () => ((await view(d, SLUG, t.id)).waitsForAi ? true : null), 10_000, "the wait");
      const q = (await write(t.id, `now-by-${how}`)).data.queued[0].id;
      const r = how === "send" ? await d.api("POST", `${T(t.id)}/queued/${q}`, {}) : await d.api("POST", `${T(t.id)}/desk/try-now`, {});
      expect(r.status).toBe(202);
      const v = await settled(d, SLUG, t.id, (x) => x.outcome === "done" && !x.running, 15_000);
      expect(v.waitsForAi ?? null).toBeNull();
      expect(codexRead(`now-by-${how}`)).toHaveLength(1);
    }
  }, 90_000);

  test("a resting teammate given another AI carries on there by itself", async () => {
    await teammate("mover", { provider: "codex" });
    await codexRunsOut();
    const t = (await d.api("POST", `${P}/tickets`, { title: "Mover's", body: "x", teammate: "mover", status: "ready", mode: "auto" })).data;
    await until(async () => ((await view(d, SLUG, t.id)).waitsForAi ? true : null), 10_000, "the wait");
    expect((await d.api("PUT", `${P}/huddle-presets/mover`, { prompt: "You are mover.", provider: "claude" })).status).toBe(200);
    const v = await settled(d, SLUG, t.id, (x) => x.outcome === "done" && !x.running, 30_000);
    expect(v).toMatchObject({ teammate: "mover", provider: "claude", desk: { who: "mover" } });
    expect(v.waitsForAi ?? null).toBeNull();
  }, 60_000);
});

describe("a message to a visitor who rests", () => {
  const turns = async (id: string) => (await d.api("GET", `${T(id)}/guests`)).data.turns;
  test("goes to the desk as a normal message once that visitor sits there", async () => {
    await codexRunsOut();
    const t = (await d.api("POST", `${P}/tickets`, { title: "Visitor takes the desk", body: "x" })).data;
    await write(t.id, "@codex moved-in hello");
    expect((await turns(t.id))[0]).toMatchObject({ key: "codex", status: "held" });
    expect((await d.api("PATCH", T(t.id), { provider: "codex" })).status).toBe(200);
    const v = await until(async () => { const x = await view(d, SLUG, t.id); return x.guestTurns?.length ? null : x; }, 10_000, "the visit to end");
    expect(v.desk).toMatchObject({ who: "codex" });
    expect(v.desk.heldForVisitors ?? 0).toBe(0);
    // Once: still waiting for the desk's Codex, or read by it.
    await until(async () => ((await view(d, SLUG, t.id)).queued ?? []).filter((q: any) => q.text.includes("moved-in hello")).length + codexRead("moved-in hello").length === 1 || null, 10_000, "its message at the desk");
    await d.api("DELETE", T(t.id));
  }, 60_000);

  test("waits held, survives a restart, can be changed, taken back or sent now, and runs once its AI is back", async () => {
    await codexRunsOut();
    const t = (await d.api("POST", `${P}/tickets`, { title: "Visitor rests", body: "x" })).data;
    const long = `@codex visitor-held one ${"word ".repeat(1000)}`;
    const a = await write(t.id, long);
    expect(a.status).toBe(202);
    const first = a.data.guestTurn;
    let list = await turns(t.id);
    expect(list[0]).toMatchObject({ id: first, key: "codex", status: "held" });
    expect(list[0].statusLine).toMatch(/^Codex is at its limit till .*: the message waits and Codex answers when it is back\.$/);
    expect(typeof list[0].restsTill).toBe("string");
    expect((await view(d, SLUG, t.id)).desk.heldForVisitors).toBe(1);
    const second = (await write(t.id, "@codex visitor-held two")).data.guestTurn;
    const third = (await write(t.id, "@codex visitor-held three")).data.guestTurn;
    expect((await write(t.id, "@codex visitor-held four")).status).toBe(429);
    // A restart keeps them.
    d.kill();
    await d.respawn();
    list = await turns(t.id);
    expect(list.map((x: any) => x.status)).toEqual(["held", "held", "held"]);
    // Also after a few passes of the watcher, while nobody has asked Codex for its meter yet.
    await Bun.sleep(1000);
    expect((await turns(t.id)).map((x: any) => x.status)).toEqual(["held", "held", "held"]);
    expect(codexRead("visitor-held")).toEqual([]);
    // Changed, taken back, sent now.
    expect((await d.api("PATCH", `${T(t.id)}/queued/${second}`, { text: "@codex visitor-held two, changed" })).status).toBe(200);
    expect((await d.api("DELETE", `${T(t.id)}/queued/${third}`)).status).toBe(200);
    expect((await turns(t.id)).map((x: any) => x.id)).toEqual([first, second]);
    expect((await d.api("POST", `${T(t.id)}/queued/${second}`, {})).status).toBe(202);
    await until(async () => ((await turns(t.id)).find((x: any) => x.id === second)?.status === "done" ? true : null), 20_000, "the sent one");
    expect(codexRead("visitor-held two, changed")).toHaveLength(1);
    expect((await turns(t.id)).map((x: any) => x.id)).toEqual([first, second]);
    // Its turn told the board Codex is back: the first one runs by itself, whole.
    await until(async () => ((await turns(t.id)).find((x: any) => x.id === first)?.status === "done" ? true : null), 20_000, "the first one");
    expect(codexRead("visitor-held one")).toHaveLength(1);
    expect(codexRead("visitor-held one")[0]).toContain("word ".repeat(1000).trim());
  }, 90_000);

  test("a turn the limit cuts off waits, whole, with the one behind it; neither runs again before the reset", async () => {
    const t = (await d.api("POST", `${P}/tickets`, { title: "Cut off", body: "x" })).data;
    const first = (await write(t.id, "@codex SLOW cut-off one LIMIT")).data.guestTurn;
    const second = (await write(t.id, `@codex cut-off two ${"word ".repeat(2000)}`)).data.guestTurn;
    const list = await until(async () => { const l = await turns(t.id); return l.every((x: any) => x.status === "held" || x.status === "failed") ? l : null; }, 20_000, "both to wait");
    expect(list.map((x: any) => [x.id, x.status])).toEqual([[first, "held"], [second, "held"]]);
    expect(meta(t.id).guestTurns[1].fullText).toContain("word ".repeat(2000).trim());
    expect(schemaProblems("ticket.schema.json", { ...meta(t.id), body: "x" }, t.id)).toEqual([]);
    await Bun.sleep(1500);
    expect(codexRead("cut-off one")).toHaveLength(1);
    expect(codexRead("cut-off two")).toHaveLength(0);
  }, 60_000);

  test("without a meter, a cut-off turn still waits for its reset instead of starting again on every pass", async () => {
    const t = (await d.api("POST", `${P}/tickets`, { title: "Claude visits", body: "x", provider: "codex" })).data;
    const turn = (await write(t.id, "@claude cut-claude [limit:3600]")).data.guestTurn;
    const x = await until(async () => { const l = await turns(t.id); return l[0].status === "working" || l[0].status === "queued" ? null : l[0]; }, 20_000, "the cut");
    expect(x).toMatchObject({ id: turn, status: "held" });
    expect(Date.parse(x.restsTill)).toBeGreaterThan(Date.now() + 3_000_000);
    await Bun.sleep(1500);
    expect((await turns(t.id))[0].status).toBe("held");
    expect(read("cut-claude")).toBe(1);
  }, 60_000);
});

describe("nobody signed in", () => {
  const states = () => [d.env.FAKE_CODEX_STATE, d.env.FAKE_AGY_STATE, d.env.FAKE_GROK_STATE];
  test("the desk is empty, the ticket and its message are kept, and it starts once an AI is signed in", async () => {
    for (const f of states()) writeFileSync(f, JSON.stringify({ signedOut: true }));
    writeFileSync(AUTH, "out");
    try {
      const all = (await d.api("POST", "/api/providers/refresh", {})).data;
      expect(all.map((p: any) => p.signedIn)).toEqual([false, false, false, false]);
      const t = (await d.api("POST", `${P}/tickets`, { title: "Nobody here", body: "x", status: "ready", mode: "auto" })).data;
      const w = await until(async () => { const x = await view(d, SLUG, t.id); return x.waitsForAi ? x : null; }, 10_000, "the wait");
      expect(w.waitsForAi).toMatchObject({ nobody: true, desk: true });
      expect(w.desk).toMatchObject({ state: "empty" });
      expect((await write(t.id, "nobody-held: hi")).data.queued[0].state).toBe("held");
      writeFileSync(AUTH, "ok");
      await d.api("POST", "/api/providers/refresh", {});
      await settled(d, SLUG, t.id, (x) => x.outcome === "done" && !x.running, 30_000);
      expect(read("nobody-held: hi")).toBe(1);
    } finally {
      for (const f of states()) writeFileSync(f, "{}");
      writeFileSync(AUTH, "ok");
    }
  }, 60_000);
});

test("another teammate waits for the end of the work; model and effort save meanwhile, and resume only this ticket on the selected teammate", async () => {
  await teammate("ink", { provider: "claude", model: "opus", effort: "high" });
  const gate = s.gate("settings");
  const tag = s.set("settings", [{
    calls: [{ method: "POST", path: `${P}/tickets/{ticket}/run-plan`, body: { items: PLAN } }],
    outputs: { "draft.md": "Keep my edits" }, waitFile: gate.file,
  }, { summary: "Finished." }]);
  const make = async (title: string) => (await d.api("POST", `${P}/tickets`, { title, body: tag, mode: "auto", provider: "claude" })).data;
  const other = await make("Leave alone");
  const t = await make("Settings");
  const path = T(t.id);
  const post = (what: string, body = {}) => d.api("POST", `${path}/desk/${what}`, body);
  const defaults = { who: "ink", model: null, effort: null };
  try {
    await d.api("PATCH", path, { status: "ready" });
    await until(async () => (await view(d, SLUG, t.id)).desk.steps || null, 30_000, "first plan");
    expect((await d.api("POST", `${path}/desk/pause`, {}, { "x-ckanban-run": `${SLUG}/${other.id}` })).status).toBe(403);
    expect((await d.api("PATCH", path, { effort: "low" })).data).toMatchObject({ running: true, effort: "low" });
    expect((await post("settings", defaults)).status).toBe(409);
    expect((await post("pause")).status).toBe(202);
    const stopped = await settled(d, SLUG, t.id, x => x.outcome === "stopped");
    expect((await post("settings", { ...defaults, model: "gpt-fake-1" })).status).toBe(400);
    expect((await post("settings", { ...defaults, who: "missing" })).status).toBe(404);
    expect((await post("settings", defaults)).data).toMatchObject({ running: false, teammate: "ink", model: "opus", effort: "high", outcome: "stopped" });
    const saved = (await post("settings", { ...defaults, model: "sonnet", effort: "low" })).data;
    expect(saved.runPlan.items).toEqual(stopped.runPlan.items);
    expect(readFileSync(join(d.home, "profiles", SLUG, "tickets", t.id, "outputs", "draft.md"), "utf8")).toBe("Keep my edits");
    expect(saved.earlierSessions).toHaveLength(1);
    expect(saved.earlierSessions[0].sessionId).toBe(stopped.sessionId);
    expect(s.runs("settings")).toHaveLength(1);
    expect((await Promise.all([post("resume"), post("resume")])).map(r => r.status).sort()).toEqual([202, 409]);
    await until(() => s.runs("settings")[1] || null, 30_000, "resume");
    const run = s.runs("settings")[1];
    expect(run.args.join(" ")).toContain("You are ink.");
    expect(run.args[run.args.indexOf("--model") + 1]).toBe("sonnet");
    expect(run.args[run.args.indexOf("--effort") + 1]).toBe("low");
    expect(run.prompt).toContain("# Hand-off");
    expect(run.prompt).toContain("Check on a phone");
    await settled(d, SLUG, t.id, () => true);
    expect(s.runs("settings")).toHaveLength(2);
    expect(await view(d, SLUG, other.id)).toMatchObject({ status: other.status, running: false, desk: { who: other.desk.who } });
  } finally {
    gate.release();
  }
}, 90_000);
