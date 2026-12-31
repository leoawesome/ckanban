// Outside-in contract: what keeps the AIs' wide rights safe (the review of 23 Dec 2026, t_20261223_xdyz). Two tickets
// can't start each other forever by any route; what an AI deletes stays on record; deleting work in progress and a
// second immediate restart first say what is lost and how to go on; a run's name alone proves nothing. The calls are
// made with the live pass a held run or chat wrote down (`live`, `quick`), as its own tools make them.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon, until } from "./daemon";
import { defaultId, fixtureBot, startRoomDaemon } from "./huddle-bots";
import { startMcp } from "./mcp";
import { Scripts, running, scriptDir, sessionSaved, settled, sh, view } from "./runs";
import { asUser } from "./user-browser";

const A = "guards";
const B = "beside";
const PA = `/api/profiles/${A}`;
const PB = `/api/profiles/${B}`;
let root: string;
let d: Daemon;
let s: Scripts;
let gem: string;
let second: string;
let seq = 0;

type Caller = { id: string; headers: Record<string, string>; env: Record<string, string>; release(): void };

const create = async (base: string, body: Record<string, unknown>) => {
  const r = await d.api("POST", `${base}/tickets`, { body: "Something.", ...body });
  expect(r.status, r.text).toBe(201);
  return r.data;
};
const texts = async (base: string, id: string): Promise<string[]> => (await d.api("GET", `${base}/tickets/${id}/comments`)).data.map((c: any) => c.text);
const status = async (path: string) => (await d.api("GET", path)).status;
const file = (...p: string[]) => (existsSync(join(d.home, ...p)) ? readFileSync(join(d.home, ...p), "utf8") : "");
const passStep = (name: string) => `printf '%s' "$CKANBAN_TEAM_TOKEN" > '${join(root, name)}.tmp' && mv '${join(root, name)}.tmp' '${join(root, name)}'`;
const read = (name: string) => until(() => (existsSync(join(root, name)) ? readFileSync(join(root, name), "utf8") : ""), 40_000, `the pass of ${name}`);

/** A run held at a gate, with the headers its own tools send. */
async function live(slug = A, body: Record<string, unknown> = {}, again = 0): Promise<Caller> {
  const name = `live${++seq}`;
  const gate = s.gate(name);
  const steps = Array.from({ length: again + 1 }, (_, i) => ({ sh: [passStep(`${name}.${i}`)], waitFile: gate.file }));
  const t = await create(`/api/profiles/${slug}`, { title: `Caller ${name}`, status: "ready", mode: "auto", ...body, body: `Hold. ${s.set(name, steps)}` });
  const pass = await read(`${name}.0`);
  return caller(`${slug}/${t.id}`, pass, gate.release);
}
const caller = (owner: string, pass: string, release: () => void): Caller => ({
  id: owner.split("/")[1],
  headers: { "x-ckanban-run": owner, "x-ckanban-team-pass": pass },
  env: { CKANBAN_TICKET: owner, CKANBAN_TEAM_TOKEN: pass },
  release,
});

/** A quick chat held at a gate. */
async function quick(slug = A): Promise<Caller> {
  const name = `quick${++seq}`;
  const gate = s.gate(name);
  const script = join(root, `${name}.sh`);
  writeFileSync(script, `${passStep(name)}\nwhile kill -0 ${process.pid} 2>/dev/null && [ -d '${root}' ] && [ ! -e '${gate.file}' ]; do sleep 0.2; done\n`);
  const chat = await asUser(d.url, "POST", `/api/profiles/${slug}/chats`, { ai: `teammate:${gem}`, text: `RUN-FILE ${script}` });
  expect(chat.status, chat.text).toBe(201);
  const pass = await read(name);
  return { id: chat.data.id, headers: { "x-ckanban-quick-chat": `${slug}/${chat.data.id}`, "x-ckanban-team-pass": pass }, env: { CKANBAN_QUICK_CHAT: `${slug}/${chat.data.id}`, CKANBAN_TEAM_TOKEN: pass }, release: gate.release };
}

/** A ticket whose run works until its gate opens. */
async function busy(base: string, body: Record<string, unknown> = {}) {
  const name = `busy${++seq}`;
  const gate = s.gate(name);
  const t = await create(base, { title: `Busy ${name}`, status: "ready", mode: "auto", ...body, body: `Wait. ${s.set(name, [{ waitFile: gate.file }])}` });
  await running(d, base.split("/").pop()!, t.id);
  return { id: t.id, title: t.title, release: gate.release };
}

async function setup() {
  root = mkdtempSync(join(tmpdir(), "ck-contract-guards-"));
  s = new Scripts(scriptDir(root));
  d = await startRoomDaemon({ env: { FAKE_SCRIPT_DIR: s.dir, FAKE_TRANSCRIPT: "1" } });
  gem = fixtureBot(d, "gemini", { provider: "gemini" });
  second = fixtureBot(d, "second", { provider: "claude" });
  const other = join(d.project, "..", "other-project");
  sh(["mkdir", "-p", other], root);
  for (const dir of [d.project, other]) {
    sh(["git", "init", "-q", "-b", "main"], dir);
    writeFileSync(join(dir, "seed.txt"), "seed\n");
    sh(["git", "add", "-A"], dir);
    sh(["git", "commit", "-qm", "start"], dir);
  }
  expect((await d.api("POST", "/api/profiles", { name: "Guards", path: d.project })).status).toBe(201);
  expect((await d.api("POST", "/api/profiles", { name: "Beside", path: other })).status).toBe(201);
}
const teardown = async () => {
  await d?.stop();
  rmSync(root, { recursive: true, force: true });
};

describe("on one board", () => {
  beforeAll(setup, 60_000);
  afterAll(teardown, 30_000);

  describe("two tickets starting each other", () => {
    test("by handing over: the loop ends with the guard's answer", async () => {
      const tag = `loop${++seq}`;
      const log = join(root, `${tag}.txt`);
      const make = async (n: string) => {
        const t = await create(PA, { title: `Loop ${n}`, status: "planning", body: `x ${s.set(tag + n, [{}])}` });
        await until(() => s.runs(tag + n).length, 30_000, "the Planning reply");
        await settled(d, A, t.id);
        expect((await d.api("PATCH", `${PA}/tickets/${t.id}`, { status: "review" })).status).toBe(200);
        return t.id;
      };
      const [a, b] = [await make("a"), await make("b")];
      for (const [n, other] of [["a", b], ["b", a]]) {
        const f = join(root, `${tag}${n}.sh`);
        writeFileSync(f, `for i in 1 2 3 4 5 6 7 8 9 10 11 12; do for w in ${defaultId} ${second}; do
c=$(curl -s -m 20 -o '${log}.${n}' -w '%{http_code}' -X POST -H 'content-type: application/json' -H "x-ckanban-run: $CKANBAN_TICKET" -H "x-ckanban-team-pass: $CKANBAN_TEAM_TOKEN" -d "{\\"who\\":\\"$w\\"}" '${d.url}${PA}/tickets/${other}/desk/carry')
if [ "$c" = 202 ]; then echo ok >> '${log}'; exit 0; fi
if grep -q 'keep starting each other' '${log}.${n}'; then echo guard >> '${log}'; exit 0; fi; done; sleep 0.4; done`);
        s.set(tag + n, Array.from({ length: 10 }, () => ({ sh: [`sh ${f}`] })));
      }
      expect((await d.api("POST", `${PA}/tickets/${a}/desk/carry`, { who: second })).status).toBe(202);
      const lines = await until(() => {
        const l = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
        return l.includes("guard") || l.length > 8 ? l : null;
      }, 60_000, "the loop's end");
      expect(lines.at(-1)).toBe("guard");
      expect(lines.length).toBeLessThan(7);
      expect((await view(d, A, a)).startedBy.chain).toContain(b);
    }, 120_000);

    test("every route that starts a ticket asks the guard, and the chain is saved", async () => {
      const target = await create(PA, { title: "Target", status: "planning", body: `x ${s.set("target", [{}, {}, {}])}` });
      await until(() => s.runs("target").length, 30_000, "the Planning reply");
      await settled(d, A, target.id);
      expect((await d.api("PATCH", `${PA}/tickets/${target.id}`, { status: "review" })).status).toBe(200);
      const c = await live(A, {}, 1);
      const started = await d.api("POST", `${PA}/tickets/${target.id}/desk/carry`, { who: second }, c.headers);
      expect(started.status, started.text).toBe(202);
      expect((await view(d, A, target.id)).startedBy).toMatchObject({ ticketId: c.id, chain: [c.id] });
      await settled(d, A, target.id, (t) => !!t.outcome);
      // The caller was itself started by the target twice (written while the board is off; its run carries on after).
      await d.kill();
      const f = join(d.home, "profiles", A, "tickets", c.id, "ticket.md");
      const chain = JSON.stringify({ ticketId: target.id, depth: 4, chain: [target.id, c.id, target.id] });
      writeFileSync(f, readFileSync(f, "utf8").replace(/^---\n/, `---\nstartedBy: ${chain}\n`));
      await d.respawn();
      const pass = await read(`live${seq}.1`);
      const again = caller(`${A}/${c.id}`, pass, c.release);
      const at = `${PA}/tickets/${target.id}`;
      const routes: [string, string, unknown][] = [
        ["PATCH", "", { status: "ready" }],
        ["POST", "/chat", { text: "Go on" }],
        ["POST", "/desk/carry", { who: defaultId }],
        ["POST", "/desk/resume", {}],
        ["POST", "/desk/try-now", {}],
        ["POST", "/desk/wait", {}],
        ["POST", "/desk/undo", {}],
        ["POST", "/handoff", { provider: "gemini" }],
        ["POST", "/stall", { action: "restart" }],
        ["POST", "/limit", { action: "continue" }],
        ["POST", "/limit", { auto: true }],
        ["POST", "/queued/m1", {}],
        ["POST", "/done-check", { action: "retry" }],
        ["POST", "/pr/resolve-conflicts", {}],
        ["POST", "/pr/send-failures", {}],
        ["POST", "/follow-up/now", {}],
        ["POST", "/follow-up", { after: "1h", note: "x" }],
        ["POST", "/plan", { action: "resume" }],
        ["POST", "/plan", { action: "start" }],
        ["POST", "/fresh-session", {}],
        ["POST", "/take-over", {}],
      ];
      const got = [];
      for (const [m, p, b] of routes) {
        const r = await d.api(m, at + p, b, again.headers);
        got.push([m, p, r.status, /keep starting each other/.test(r.text) ? "guard" : r.text.slice(0, 160)]);
      }
      const huddle = await d.api("POST", `${PA}/huddles/auto`, { ticketId: target.id, reason: "x", roster: [{ botId: second }] }, again.headers);
      got.push(["POST", "/huddles/auto", huddle.status, /keep starting each other/.test(huddle.text) ? "guard" : huddle.text.slice(0, 160)]);
      expect(got).toEqual([...routes.map(([m, p]) => [m, p, 409, "guard"]), ["POST", "/huddles/auto", 409, "guard"]]);
      // The user isn't held by it, and starting it clears the chain.
      const user = await d.api("POST", `${at}/desk/carry`, { who: defaultId });
      expect(user.status, user.text).toBe(202);
      expect((await view(d, A, target.id)).startedBy ?? null).toBeNull();
      c.release();
    }, 180_000);

    test("a quick chat's and a main ticket's starts carry the chain", async () => {
      const q = await quick();
      const one = await create(PA, { title: "From a quick chat", body: `x ${s.set("fromquick", [{}])}` });
      expect((await d.api("PATCH", `${PA}/tickets/${one.id}`, { status: "ready" }, q.headers)).status).toBe(200);
      expect((await view(d, A, one.id)).startedBy).toMatchObject({ quickChat: q.id, chain: [q.id] });
      q.release();
      const main = await live(A, { main: true });
      const made = await d.api("POST", `${PA}/tickets`, { title: "Its task", body: `x ${s.set("itstask", [{}, {}])}`, partOf: main.id, kind: "build" }, main.headers);
      expect(made.status, made.text).toBe(201);
      await settled(d, A, made.data.id, (t) => !!t.outcome);
      expect((await d.api("POST", `${PA}/tickets/${made.data.id}/chat`, { text: "Once more" }, main.headers)).status).toBe(202);
      expect((await view(d, A, made.data.id)).startedBy).toMatchObject({ ticketId: main.id, chain: [main.id] });
      main.release();
    }, 120_000);

    test("tasks started later can still message their main ticket", async () => {
      const name = `lead${++seq}`;
      const steps = [0, 1, 2].map((i) => ({ gate: s.gate(`${name}gate${i}`), pass: `${name}.${i}` }));
      const main = await create(PA, {
        title: "Lead",
        status: "ready",
        mode: "auto",
        main: true,
        body: `Lead. ${s.set(name, [...steps.map((x) => ({ sh: [passStep(x.pass)], waitFile: x.gate.file })), {}, {}, {}])}`,
      });
      const tasks: Caller[] = [];
      for (const [i, x] of steps.entries()) {
        // Its run (the first by the user, each later one by a task's message) starts one more task, then ends.
        const lead = caller(`${A}/${main.id}`, await read(x.pass), x.gate.release);
        const step = `${name}task${i}`;
        const gate = s.gate(`${step}gate`);
        const t = await d.api("POST", `${PA}/tickets`, { title: `Task ${i}`, body: `x ${s.set(step, [{ sh: [passStep(step)], waitFile: gate.file }, {}, {}])}`, partOf: main.id, kind: "build" }, lead.headers);
        expect(t.status, t.text).toBe(201);
        const task = caller(`${A}/${t.data.id}`, await read(step), gate.release);
        tasks.push(task);
        lead.release();
        // It stays "in progress" while its tasks work.
        await until(async () => !(await view(d, A, main.id)).running, 30_000, "the end of the main ticket's run");
        const told = await d.api("POST", `${PA}/tickets/${main.id}/chat`, { text: "Here is what I found" }, task.headers);
        expect(told.status, `task ${i}: ${told.text}`).toBe(202);
      }
      const chain: string[] = (await view(d, A, main.id)).startedBy.chain;
      expect(chain.filter((id) => id === main.id).length).toBeGreaterThanOrEqual(2);
      for (const t of tasks) t.release();
    }, 120_000);
  });

  describe("deleting", () => {
    test("a working ticket with unsaved changes: first what would be lost, then its title on record", async () => {
      const f = await create(PA, { title: "Zebra idle" });
      const work = await busy(PA, { title: "Zebra work" });
      const wt = await until(async () => (await view(d, A, work.id)).worktree, 30_000, "its copy of the folder");
      writeFileSync(join(wt, "unsaved.txt"), "not saved\n");
      const c = await live();
      const first = await d.api("DELETE", `${PA}/tickets/${work.id}`, {}, c.headers);
      expect(first.status, first.text).toBe(409);
      for (const part of ["Nothing was deleted", work.id, "Zebra work", wt, "force: true"]) expect(first.data.error).toContain(part);
      expect(await status(`${PA}/tickets/${work.id}`)).toBe(200);
      const done = await d.api("DELETE", `${PA}/tickets/${work.id}`, { force: true }, c.headers);
      expect(done.status, done.text).toBeLessThan(300);
      // The copy with unsaved changes stays, and the answer says where.
      expect(existsSync(join(wt, "unsaved.txt"))).toBe(true);
      expect(done.text).toContain(wt);
      expect(await status(`${PA}/tickets/${work.id}`)).toBe(404);
      expect((await texts(PA, c.id)).join("\n")).toContain(`Deleted ${work.id} ("Zebra work")`);
      // An idle ticket with nothing to lose goes at once.
      expect((await d.api("DELETE", `${PA}/tickets/${f.id}`, {}, c.headers)).status).toBeLessThan(300);
      c.release();
      work.release();
    }, 120_000);

    test("a main ticket's tasks are named before and on record after", async () => {
      const lead = await live(A, { main: true });
      const made = await d.api("POST", `${PA}/tickets`, { title: "Giraffe task", body: `x ${s.set("giraffe", [{}])}`, partOf: lead.id, kind: "build" }, lead.headers);
      expect(made.status, made.text).toBe(201);
      await settled(d, A, made.data.id, (t) => !!t.outcome);
      lead.release();
      await settled(d, A, lead.id);
      const c = await live();
      const first = await d.api("DELETE", `${PA}/tickets/${lead.id}`, {}, c.headers);
      expect(first.status, first.text).toBe(409);
      expect(first.data.error).toContain("Giraffe task");
      expect((await d.api("DELETE", `${PA}/tickets/${lead.id}`, { force: true }, c.headers)).status).toBeLessThan(300);
      const log = (await texts(PA, c.id)).join("\n");
      expect(log).toContain(lead.id);
      expect(log).toContain(`${made.data.id} ("Giraffe task")`);
      c.release();
    }, 120_000);

    test("a ticket that deletes itself leaves its title in the board's file", async () => {
      const c = await live(A, { title: "Lion own" });
      const first = await d.api("DELETE", `${PA}/tickets/${c.id}`, {}, c.headers);
      expect(first.status, first.text).toBe(409);
      expect((await d.api("DELETE", `${PA}/tickets/${c.id}`, { force: true }, c.headers).catch(() => ({ status: 0 }))).status).toBeLessThan(300);
      await until(async () => (await status(`${PA}/tickets/${c.id}`)) === 404, 30_000, "the ticket to go");
      expect(file("profiles", A, "ai-changes.jsonl")).toContain(`Deleted ${c.id} (\\"Lion own\\")`);
      c.release();
    }, 90_000);

    test("the user's own delete asks nothing", async () => {
      const w = await busy(PA);
      expect((await d.api("DELETE", `${PA}/tickets/${w.id}`)).status).toBe(204);
      w.release();
    }, 60_000);

    test("delete_ticket says it and takes force", async () => {
      const c = await live();
      const w = await busy(PA);
      const m = await startMcp(d, { env: c.env });
      try {
        const first = await m.call("delete_ticket", { id: w.id });
        expect(first.text).toContain("force: true");
        expect(await status(`${PA}/tickets/${w.id}`)).toBe(200);
        const then = await m.call("delete_ticket", { id: w.id, force: true });
        expect(then.isError, then.text).toBe(false);
        expect(await status(`${PA}/tickets/${w.id}`)).toBe(404);
      } finally {
        await m.close();
      }
      c.release();
      w.release();
    }, 90_000);
  });

  test("update_board refuses a setting it doesn't know and lists the ones it does", async () => {
    const c = await live();
    const m = await startMcp(d, { env: c.env });
    try {
      const odd = await m.call("update_board", { settings: { stalMinutes: 5 } });
      expect(odd.isError).toBe(true);
      for (const part of ["stalMinutes", "stallMinutes", "doneCheck", "reviewLimit"]) expect(odd.text).toContain(part);
    } finally {
      await m.close();
    }
    c.release();
  }, 60_000);

  test("moving a working ticket to Done gets a quick chat the same answer as a run", async () => {
    const w = await busy(PA);
    const q = await quick();
    const r = await d.api("PATCH", `${PA}/tickets/${w.id}`, { status: "done" }, q.headers);
    expect(r.status, r.text).toBe(409);
    expect(r.data.error).toContain("working right now");
    q.release();
    w.release();
  }, 60_000);

  test("and a main ticket", async () => {
    const main = await live(A, { main: true });
    const g = s.gate("maintask");
    const made = await d.api("POST", `${PA}/tickets`, { title: "Working task", body: `x ${s.set("maintask", [{ waitFile: g.file }])}`, partOf: main.id, kind: "build" }, main.headers);
    await running(d, A, made.data.id);
    expect((await d.api("PATCH", `${PA}/tickets/${made.data.id}`, { status: "done" }, main.headers)).status).toBe(409);
    g.release();
    main.release();
  }, 120_000);

  test("a working run's bare name gives nothing a program without it lacks", async () => {
    const w = await busy(PA);
    const target = await create(PA, { title: "Bare target" });
    const bare = { "x-ckanban-run": `${A}/${w.id}` };
    const calls: [string, string, unknown][] = [
      ["PATCH", `${PA}/tickets/${target.id}`, { browsers: [] }],
      ["PATCH", PA, { browsers: [] }],
      ["POST", "/api/restart/now", {}],
      ["POST", "/api/ai-tools/claude/update", {}],
      ["PUT", "/api/floating-ais", {}],
    ];
    for (const [m, p, b] of calls) expect([m, p, (await d.api(m, p, b)).status, (await d.api(m, p, b, bare)).status]).toEqual([m, p, 403, 403]);
    w.release();
  }, 90_000);

  test("a saved key never lands in the file of changes", async () => {
    const key = "sk-guards-0123456789abcdef";
    const saved = await asUser(d.url, "POST", "/api/passes", { name: "Guard key", kind: "key", secret: key });
    expect(saved.status, saved.text).toBeLessThan(300);
    const q = await quick();
    expect((await d.api("PATCH", PB, { doneCheck: `echo ${key}` }, q.headers)).status).toBe(200);
    const log = file("profiles", A, "ai-changes.jsonl");
    expect(log).toContain("doneCheck");
    expect(log).not.toContain(key);
    q.release();
  }, 60_000);

  test("a ticket made from a quick chat stays with its teammate, and the refusal says what to do", async () => {
    const t = await create(PA, { title: "From a chat" });
    const md = join(d.home, "profiles", A, "tickets", t.id, "ticket.md");
    const session = "11111111-2222-4333-8444-555555555555";
    writeFileSync(md, readFileSync(md, "utf8").replace(/^sessionId: .*\n/m, "").replace(/^title: /m, `workdir: ${d.project}\nsessionId: ${session}\ntitle: `));
    await until(async () => (await view(d, A, t.id)).sessionId === session, 20_000, "the board to read the file");
    const r = await d.api("POST", `${PA}/tickets/${t.id}/desk/carry`, { who: second });
    expect(r.status).toBe(409);
    expect(r.data.error).toBe("This ticket began as a quick chat and stays with its teammate. Make a new ticket to give the work to someone else.");
  }, 60_000);

  test("deleting a whole board, also the caller's own: first what goes, then every title in a file that stays", async () => {
    const t = await create(PB, { title: "Panther ticket" });
    const w = await busy(PB, { title: "Panther work" });
    const q = await quick(B);
    const first = await d.api("DELETE", PB, {}, q.headers);
    expect(first.status, first.text).toBe(409);
    for (const part of ["Nothing was deleted", "Panther work", "force: true"]) expect(first.data.error).toContain(part);
    expect(await status(`${PB}/tickets/${t.id}`)).toBe(200);
    const r = await d.api("DELETE", PB, { force: true }, q.headers);
    expect(r.status, r.text).toBeLessThan(300);
    expect((await d.api("GET", "/api/profiles")).data.map((p: any) => p.slug)).toEqual([A]);
    const log = file("ai-changes.jsonl");
    for (const part of ["Panther ticket", "Panther work", t.id, w.id, "Beside", q.id]) expect(log).toContain(part);
    q.release();
    w.release();
  }, 90_000);
});

describe("restarting at once", () => {
  beforeAll(setup, 60_000);
  afterAll(teardown, 30_000);

  test("lists all it cuts off, tells the asker it is done, and asks before doing it again", async () => {
    const asker = await live(A, { title: "Asker" }, 2);
    const n = seq;
    const host = await create(PA, { title: "Visited", status: "review" });
    const script = join(root, "visit.sh");
    writeFileSync(script, "sleep 100\n");
    expect((await d.api("POST", `${PA}/tickets/${host.id}/chat`, { text: `@gemini RUN-FILE ${script}` })).status).toBe(202);
    await until(async () => (await d.api("GET", `${PA}/tickets/${host.id}/guests`)).data.turns.some((t: any) => t.status === "working"), 30_000, "the visitor");
    const q = await quick();
    const run = s.runs(`live${n}`)[0];
    await sessionSaved(d, run.cwd, run.args[run.args.indexOf("--session-id") + 1]);

    const r = await d.api("POST", "/api/restart/now", {}, asker.headers);
    expect(r.status, r.text).toBe(200);
    const kinds = Object.fromEntries(r.data.cutOff.map((c: any) => [c.kind, c]));
    expect(kinds.run).toMatchObject({ id: asker.id, title: "Asker", carriesOn: true });
    expect(kinds.visitor).toMatchObject({ id: host.id, title: "Visited", carriesOn: false });
    expect(kinds.quickChat).toMatchObject({ id: q.id, carriesOn: true });
    expect(await d.exited()).toBe(0);
    await d.respawn();

    const next = caller(asker.headers["x-ckanban-run"], await read(`live${n}.1`), asker.release);
    expect(s.runs(`live${n}`)[1].prompt).toMatch(/restart you asked for is done/i);
    const again = await d.api("POST", "/api/restart/now", {}, next.headers);
    expect(again.status, again.text).toBe(409);
    for (const part of ["Asker", "Visited", "again: true"]) expect(again.data.error).toContain(part);
    expect((await d.api("GET", "/api/restart")).data.mode).toBeNull();
    // The tool says the same, and goes on with again.
    const m = await startMcp(d, { env: next.env });
    try {
      expect((await m.call("restart_board", { now: true })).text).toContain("again: true");
      const go = await m.call("restart_board", { now: true, again: true });
      expect(go.isError, go.text).toBe(false);
      expect(go.text).toContain("Asker");
    } finally {
      await m.close();
    }
    expect(await d.exited()).toBe(0);
    asker.release();
    q.release();
  }, 240_000);
});
