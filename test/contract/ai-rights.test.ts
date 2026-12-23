// Outside-in contract: the board's own AIs may do what the user can do (Leo, 23 Dec 2026), without a message from the
// user first, and nobody else may. The runs here use the real MCP server from inside the run (use-tools.ts), so the
// whole way is covered: the pass in the run's environment, the tool, the caller check and the route. The second half
// holds the other side: an outside AI, a web page, a forged, missing or ended pass change nothing.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon, until } from "./daemon";
import { readJsonl } from "./files";
import { defaultId, fixtureBot, startRoomDaemon } from "./huddle-bots";
import { MCP_CMD, startMcp } from "./mcp";
import { type Step, Scripts, running, scriptDir, settled, sh, view } from "./runs";
import { asUser } from "./user-browser";

const A = "rights";
const B = "other";
const PA = `/api/profiles/${A}`;
const PB = `/api/profiles/${B}`;
const root = mkdtempSync(join(tmpdir(), "ck-contract-rights-"));
let d: Daemon;
let s: Scripts;
let seq = 0;
/** Teammate ids by their AI. */
const bots: Record<string, string> = {};

type Call = { tool: string; args?: Record<string, unknown> };

/** A shell command that makes `calls` with the board's tools as the run it runs in, and the file with the answers. */
function useTools(calls: Call[]): { cmd: string; out: string; answers: () => { tool: string; isError: boolean; text: string }[] } {
  const n = ++seq;
  const file = join(root, `calls-${n}.json`);
  const out = join(root, `answers-${n}.jsonl`);
  writeFileSync(file, JSON.stringify(calls));
  const cmd = `CKANBAN_CONTRACT_MCP='${JSON.stringify(MCP_CMD)}' '${process.execPath}' '${join(import.meta.dir, "use-tools.ts")}' '${file}' '${out}'`;
  return { cmd, out, answers: () => (existsSync(out) ? readJsonl(out) : []) as any[] };
}

const create = async (base: string, body: Record<string, unknown>) => {
  const r = await d.api("POST", `${base}/tickets`, { body: "Something.", ...body });
  expect(r.status, r.text).toBe(201);
  return r.data;
};
const list = async (base: string): Promise<any[]> => (await d.api("GET", `${base}/tickets`)).data;
const comments = async (base: string, id: string) => JSON.stringify((await d.api("GET", `${base}/tickets/${id}/comments`)).data);
const board = async (slug: string) => (await d.api("GET", "/api/profiles")).data.find((p: any) => p.slug === slug);
/** The run's answers, once it made all of `n` calls; none may be an error. */
async function allOk(t: ReturnType<typeof useTools>, n: number) {
  await until(() => t.answers().length === n, 60_000, `${n} tool answers (${t.out})`);
  expect(t.answers().filter((a) => a.isError)).toEqual([]);
  return t.answers();
}
const disallowed = (args: string[]) => (args.includes("--disallowedTools") ? args[args.indexOf("--disallowedTools") + 1].split(",") : []);

beforeAll(async () => {
  s = new Scripts(scriptDir(root));
  d = await startRoomDaemon({ env: { FAKE_SCRIPT_DIR: s.dir, FAKE_TRANSCRIPT: "1", FAKE_ENV_PREFIXES: "CKANBAN_" } });
  for (const p of ["codex", "gemini", "grok"]) bots[p] = fixtureBot(d, p, { provider: p });
  const other = join(d.project, "..", "other-project");
  sh(["mkdir", "-p", other], root);
  // The first board's folder has version history and a local "remote" to push to.
  sh(["git", "init", "-q", "-b", "main"], d.project);
  sh(["git", "add", "-A"], d.project);
  sh(["git", "commit", "-qm", "start"], d.project);
  sh(["git", "init", "-q", "--bare", join(root, "remote.git")], root);
  sh(["git", "remote", "add", "origin", join(root, "remote.git")], d.project);
  sh(["git", "push", "-q", "origin", "main"], d.project);
  expect((await d.api("POST", "/api/profiles", { name: "Rights", path: d.project })).status).toBe(201);
  expect((await d.api("POST", "/api/profiles", { name: "Other", path: other })).status).toBe(201);
}, 60_000);

afterAll(async () => {
  await d?.stop();
  rmSync(root, { recursive: true, force: true });
}, 30_000);

describe("what a run may do on its own judgment", () => {
  test("a scheduled run nobody wrote to works on other boards, settings, memory, and deletes a ticket", async () => {
    // Another ticket with a chat to read, and one to delete.
    const talk = await create(PB, { title: "Talk", status: "review" });
    expect((await d.api("POST", `${PB}/tickets/${talk.id}/chat`, { text: "The zebra password is on the shelf" })).status).toBe(202);
    await settled(d, B, talk.id, (t) => !!t.outcome);
    const doomed = await create(PB, { title: "Old idea" });
    const t = useTools([
      { tool: "create_ticket", args: { profile: B, title: "Made by a schedule" } },
      { tool: "search_chat", args: { profile: B, ticket: talk.id, query: "zebra" } },
      { tool: "create_ticket", args: { profile: A, title: "A new feature", main: true } },
      { tool: "update_board", args: { profile: B, settings: { stallMinutes: 47 } } },
      { tool: "change_memory", args: { action: "add", kind: "rule", text: "Prefer green shelves." } },
      { tool: "delete_ticket", args: { profile: B, id: doomed.id } },
      { tool: "open_memory", args: { query: "green shelves" } },
    ]);
    const tag = s.set("nightly", [{ sh: [t.cmd] }]);
    const job = await d.api("POST", `${PA}/schedules`, { teammate: defaultId, name: "Nightly", title: "Nightly", body: `Go. ${tag}`, cron: "0 3 1 1 *" });
    expect(job.status, job.text).toBe(201);
    const fired = await d.api("POST", `${PA}/schedules/${job.data.id}/run`, {});
    const id = fired.data.entry.ticketId;
    const got = await allOk(t, 7);
    await settled(d, A, id, (x) => !!x.outcome);
    // Nobody typed to it.
    expect((await view(d, A, id)).askedUserAt ?? null).toBeNull();

    const made = (await list(PB)).find((x) => x.title === "Made by a schedule");
    expect(made).toBeTruthy();
    expect(await comments(PB, made.id)).toContain(id);
    expect(got[1].text).toContain("zebra password");
    expect((await list(PA)).find((x) => x.title === "A new feature")).toMatchObject({ main: true });
    expect((await board(B)).stallMinutes).toBe(47);
    expect(got[6].text).toContain("Prefer green shelves");
    expect((await d.api("GET", `${PB}/tickets/${doomed.id}`)).status).toBe(404);
    // Its own ticket says what it changed: the deletion with its title and board, the setting and the memory.
    const log = await comments(PA, id);
    expect(log).toContain(`Deleted ${doomed.id} (\\"Old idea\\") on Other`);
    expect(log).toMatch(/stallMinutes|stuck|board Other/i);
    expect(log).toMatch(/memory/i);
  }, 120_000);

  test("a Planning chat has its edit tools and edits a file", async () => {
    const tag = s.set("planner", [{ mode: "ok", writes: { "plan-note.txt": "edited in Planning\n" } }]);
    const t = await create(PA, { title: "Plan it", body: `Look at this. ${tag}`, status: "planning" });
    const run = await until(() => s.runs("planner")[0], 30_000, "the Planning reply");
    for (const tool of ["Edit", "Write", "NotebookEdit"]) expect(disallowed(run.args)).not.toContain(tool);
    await until(() => existsSync(join(run.cwd, "plan-note.txt")), 30_000, "the edited file");
    expect((await view(d, A, t.id)).status).toBe("planning");
  }, 60_000);

  test("a run of a main ticket pauses and resumes its own plan, and starts a huddle without being asked", async () => {
    const bot = fixtureBot(d, "helper", { provider: "claude" });
    const gate = s.gate("lead");
    const t = useTools([
      { tool: "create_ticket", args: { title: "Part one", partOf: "{ticket}", body: "Part." } },
      { tool: "plan_control", args: { action: "pause" } },
      { tool: "plan_control", args: { action: "resume" } },
      { tool: "start_huddle", args: { reason: "A second look", roster: [{ botId: bot }], maxCostUsd: 2 } },
    ]);
    const tag = s.set("lead", [{ sh: [t.cmd], waitFile: gate.file }]);
    const m = await create(PA, { title: "Lead", body: `Do it. ${tag}`, status: "ready", mode: "auto", main: true });
    try {
      await allOk(t, 4);
      const huddles = (await d.api("GET", `${PA}/huddles`)).data;
      expect(JSON.stringify(huddles)).toContain(m.id);
    } finally {
      gate.release();
    }
  }, 120_000);

  for (const ai of ["gemini", "grok"]) {
    test(`a ${ai} chat changes another board's ticket and saves to memory`, async () => {
      const target = await create(PB, { title: `For ${ai}` });
      const t = useTools([
        { tool: "update_ticket", args: { profile: B, id: target.id, title: `Renamed by ${ai}` } },
        { tool: "change_memory", args: { action: "add", kind: "rule", text: `Prefer ${ai} shelves.` } },
        { tool: "update_board", args: { settings: { reviewLimit: 900 } } },
      ]);
      const script = join(root, `${ai}.sh`);
      writeFileSync(script, t.cmd + "\n");
      const own = await create(PA, { title: `${ai} chat`, status: "planning", teammate: bots[ai] });
      expect((await d.api("POST", `${PA}/tickets/${own.id}/chat`, { text: `RUN-FILE ${script}` })).status).toBe(202);
      await allOk(t, 3);
      expect((await view(d, B, target.id)).title).toBe(`Renamed by ${ai}`);
    }, 90_000);
  }

  test("a Codex run's tools carry its live pass, until the run ends", async () => {
    const target = await create(PB, { title: "For codex" });
    const own = await create(PA, { title: "codex chat", body: "SLEEP", status: "planning", teammate: bots.codex });
    // The environment the board gives Codex for its ckanban tools, used by a stand-in for Codex's own MCP client.
    const env = await until(() => (existsSync(d.env.FAKE_CODEX_LOG) ? (readJsonl(d.env.FAKE_CODEX_LOG) as any[]) : [])
      .map((l) => l.params?.config?.mcp_servers?.ckanban?.env).find((e) => e?.CKANBAN_TICKET === `${A}/${own.id}`), 30_000, "Codex's launch");
    expect(env.CKANBAN_TEAM_TOKEN).toMatch(/^[0-9a-f]{64}$/);
    await running(d, A, own.id);
    const m = await startMcp(d, { env });
    try {
      const ok = await m.call("update_ticket", { profile: B, id: target.id, title: "Renamed by codex" });
      expect(ok.isError, ok.text).toBe(false);
      expect((await d.api("POST", `${PA}/tickets/${own.id}/stop`, {})).status).toBeLessThan(300);
      await settled(d, A, own.id);
      // The same pass after the run: refused.
      const late = await m.call("update_ticket", { profile: B, id: target.id, title: "Too late" });
      expect(late.isError).toBe(true);
      expect((await view(d, B, target.id)).title).toBe("Renamed by codex");
    } finally {
      await m.close();
    }
  }, 90_000);

  test("a quick chat has the same rights; what it deletes is written down for the board", async () => {
    const doomed = await create(PB, { title: "Quick doomed" });
    const t = useTools([
      { tool: "delete_ticket", args: { profile: B, id: doomed.id } },
      { tool: "create_ticket", args: { profile: B, title: "Made in a quick chat" } },
    ]);
    const script = join(root, "quick.sh");
    writeFileSync(script, t.cmd + "\n");
    const chat = await asUser(d.url, "POST", `${PA}/chats`, { ai: `teammate:${bots.gemini}`, text: `RUN-FILE ${script}` });
    expect(chat.status, chat.text).toBe(201);
    await allOk(t, 2);
    expect((await list(PB)).some((x) => x.title === "Made in a quick chat")).toBe(true);
    expect(readFileSync(join(d.home, "profiles", A, "ai-changes.jsonl"), "utf8")).toContain("Quick doomed");
  }, 60_000);

  for (const ai of ["gemini", "grok"]) {
    test(`a visiting teammate (${ai}) commits and pushes, uses the ckanban command and changes another ticket`, async () => {
      const f = await create(PA, { title: `Visited feature ${ai}`, status: "review" });
      const host = await create(PA, { title: `Visited ${ai}`, status: "review", partOf: f.id });
      const other = await create(PB, { title: `Beside ${ai}` });
      const branch = `visit-${ai}`;
      const t = useTools([{ tool: "update_ticket", args: { profile: B, id: other.id, title: `Visited by ${ai}` } }]);
      const cli = MCP_CMD.slice(0, -1).map((x) => `'${x}'`).join(" ");
      const script = join(root, `visit-${ai}.sh`);
      writeFileSync(script, `
echo hello > ${branch}.txt
git add ${branch}.txt && git -c user.name=t -c user.email=t@example.com commit -qm "from a visitor" && echo commit=yes || echo commit=no
git push -q origin HEAD:refs/heads/${branch} && echo push=yes || echo push=no
${cli} ticket comment ${other.id} "from the command" --profile ${B} >"${root}/cli-${ai}.txt" 2>&1 && echo command=yes || echo command=no
${t.cmd}
`);
      const r = await d.api("POST", `${PA}/tickets/${host.id}/chat`, { text: `@${ai} RUN-FILE ${script}` });
      expect(r.status, r.text).toBe(202);
      expect(r.data.guestTurn).toMatch(/^g_/);
      const turn = await until(async () => {
        const g = (await d.api("GET", `${PA}/tickets/${host.id}/guests`)).data.turns.find((x: any) => x.id === r.data.guestTurn);
        return ["done", "failed", "cut"].includes(g?.status) ? g : null;
      }, 60_000, "the visit's end");
      expect(String(turn.answer).trim().split(/\s+/)).toEqual(["commit=yes", "push=yes", "command=yes"]);
      expect(sh(["git", "--git-dir", join(root, "remote.git"), "log", "-1", "--format=%s", branch], root)).toBe("from a visitor");
      await allOk(t, 1);
      expect((await view(d, B, other.id)).title).toBe(`Visited by ${ai}`);
    }, 90_000);
  }
});

describe("who still can't", () => {
  /** The changes nobody unproven may make, with the ticket they aim at. */
  const changes = (id: string): [string, string, unknown][] => [
    ["DELETE", `${PB}/tickets/${id}`, {}],
    ["PATCH", PB, { stallMinutes: 5 }],
    ["POST", "/api/restart/now", {}],
  ];
  let target: any;
  beforeAll(async () => {
    target = await create(PB, { title: "Stays" });
  });
  const untouched = async () => {
    expect((await view(d, B, target.id)).title).toBe("Stays");
    expect((await board(B)).stallMinutes).not.toBe(5);
  };

  test("a forged pass, also with a working run's name", async () => {
    const gate = s.gate("held");
    const tag = s.set("held", [{ waitFile: gate.file }]);
    const t = await create(PA, { title: "Held", body: `Wait. ${tag}`, status: "ready", mode: "auto" });
    try {
      await running(d, A, t.id);
      for (const headers of [
        { "x-ckanban-team-pass": "f".repeat(64) },
        { "x-ckanban-team-pass": "" },
        { "x-ckanban-run": `${A}/${t.id}`, "x-ckanban-team-pass": "f".repeat(64) },
      ] as Record<string, string>[])
        for (const [method, path, body] of changes(target.id)) expect([method, path, (await d.api(method, path, body, headers)).status]).toEqual([method, path, 403]);
      await untouched();
    } finally {
      gate.release();
    }
    await settled(d, A, t.id);
  }, 90_000);

  test("a run that names itself, or another one, without a pass", async () => {
    // From inside a run: a program the board started, so its own word isn't enough.
    const gate = s.gate("busy");
    const busy = await create(PA, { title: "Busy", body: `Wait. ${s.set("busy", [{ waitFile: gate.file }])}`, status: "ready", mode: "auto" });
    await running(d, A, busy.id);
    const out = join(root, "bare.txt");
    const curl = (run: string) => `curl -s -m 30 -o /dev/null -w '%{http_code}\\n' -X DELETE -H 'content-type: application/json' -H "x-ckanban-run: ${run}" -d '{}' http://127.0.0.1:${d.port}${PB}/tickets/${target.id} >> '${out}'`;
    const bare: Step = { sh: [curl("$CKANBAN_TICKET"), curl(`${A}/${busy.id}`), curl("nope/t_gone")] };
    const t = await create(PA, { title: "Bare", body: `Try. ${s.set("bare", [bare])}`, status: "ready", mode: "auto" });
    try {
      await settled(d, A, t.id, (x) => !!x.outcome, 100_000);
      expect(readFileSync(out, "utf8").trim().split("\n")).toEqual(["403", "403", "403"]);
      await untouched();
    } finally {
      gate.release();
    }
  }, 150_000);

  test("a finished run named from outside", async () => {
    const t = await create(PA, { title: "Idle" });
    for (const [method, path, body] of changes(target.id)) expect([method, path, (await d.api(method, path, body, { "x-ckanban-run": `${A}/${t.id}` })).status]).toEqual([method, path, 403]);
    await untouched();
  }, 60_000);

  test("a web page and an outside AI", async () => {
    for (const headers of [{ origin: "https://evil.example" }, { "x-ckanban-agent": "a_made_up" }] as Record<string, string>[])
      for (const [method, path, body] of changes(target.id)) expect([method, path, (await d.api(method, path, body, headers)).status >= 400]).toEqual([method, path, true]);
    await untouched();
  }, 60_000);
});
