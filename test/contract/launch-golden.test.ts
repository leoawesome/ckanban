// Outside-in golden of every way the board starts `claude` (the AI provider layer's "no behaviour change" check): for
// each kind of launch, the fake Claude (test/fixtures/fake-claude.ts) records its command line in order, its folder, and
// the environment variables the board gives it (FAKE_ENV_PREFIXES); side calls too (FAKE_ARGS_SIDE). The test compares
// them, with paths, ids, ports and times masked, against test/contract/golden/launches.json.
// The prompt texts are not compared (prompt wording changes on its own), only whether there was one.
// To record again after a change that is meant to change a launch: CKANBAN_GOLDEN_UPDATE=1 bun test test/contract/launch-golden.test.ts
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DAEMON_CMD, type Daemon, until } from "./daemon";
import { startAgentDaemon as startDaemon } from "./huddle-bots";
import { readJsonl } from "./files";
import { phone, writeRemoteJson } from "./phone";
import { Scripts, scriptDir, settled, sh, view } from "./runs";

const GOLDEN = join(import.meta.dir, "golden", "launches.json");
const UPDATE = !!process.env.CKANBAN_GOLDEN_UPDATE;
const SLUG = "launch";
const GIT = "launchgit";
const LONG = "This reply has a lot of words in it so that it can be simplified by the side call, which needs at least twenty five words in one message before it bothers at all.";

let d: Daemon;
let s: Scripts;
let root: string;
let gitProject: string;
const recorded: { label: string; calls: unknown[] }[] = [];

function initRepo(dir: string) {
  mkdirSync(dir, { recursive: true });
  sh(["git", "init", "-q", "-b", "main"], dir);
  sh(["git", "config", "user.name", "Contract"], dir);
  sh(["git", "config", "user.email", "contract@example.com"], dir);
  writeFileSync(join(dir, "README.md"), "# Contract test project\n");
  sh(["git", "add", "-A"], dir);
  sh(["git", "commit", "-q", "-m", "first"], dir);
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "ck-contract-launch-"));
  s = new Scripts(scriptDir(root));
  gitProject = join(root, "git", "project");
  initRepo(gitProject);
  const planFile = join(root, "plan.json");
  writeFileSync(planFile, JSON.stringify([{ match: "LONG", text: LONG }]));
  d = await startDaemon({
    env: {
      FAKE_SCRIPT_DIR: s.dir, FAKE_TRANSCRIPT: "1", FAKE_UUIDS: "1", FAKE_SIDE_JSON: "1", FAKE_ARGS_SIDE: "1", FAKE_PLAN_FILE: planFile,
      FAKE_ENV_PREFIXES: "CKANBAN_,CLAUDE,ANTHROPIC,MCP_,ENABLE_,DISABLE_", FAKE_ENV_KEYS: "HOME,PATH,TMPDIR",
    },
  });
  expect((await d.api("POST", "/api/profiles", { name: "Launch", path: d.project })).status).toBe(201);
  expect((await d.api("POST", "/api/profiles", { name: "Launchgit", path: gitProject })).status).toBe(201);
  expect((await d.api("PATCH", `/api/profiles/${GIT}`, { doneCheck: "test -f ok.txt" })).status).toBe(200);
  writeRemoteJson(d.home, true);
}, 60_000);

afterAll(async () => {
  await d?.stop();
  rmSync(root, { recursive: true, force: true });
}, 30_000);

const T = (slug = SLUG) => `/api/profiles/${slug}/tickets`;
const tp = (id: string, rest = "", slug = SLUG) => `${T(slug)}/${id}${rest}`;
const calls = (): any[] => (existsSync(d.env.FAKE_ARGS_FILE) ? readJsonl(d.env.FAKE_ARGS_FILE) : []);

async function create(body: Record<string, unknown>, slug = SLUG, headers: Record<string, string> = {}): Promise<any> {
  const r = await d.api("POST", T(slug), { body: "", mode: "auto", ...body }, headers);
  expect(r.status).toBe(201);
  return r.data;
}

/** Sends a chat message and waits until the run it started has ended. */
async function chatAndWait(id: string, text: string, slug = SLUG) {
  const sent = Date.now();
  expect((await d.api("POST", tp(id, "/chat", slug), { text })).status).toBeLessThan(300);
  return ended(id, sent, slug);
}
function ended(id: string, since: number, slug = SLUG) {
  return until(async () => {
    const t = await view(d, slug, id);
    return !t.running && t.runEndedAt && Date.parse(t.runEndedAt) >= since && !(t.queued ?? []).length ? t : null;
  }, 30_000, `ticket ${id}'s run to end`);
}

const REPO = resolve(import.meta.dir, "..", "..");
/** A run of the chat (stream-json), as opposed to a side call or a context check (`-p --output-format json`). */
const isRun = (c: any) => !c.side;
const ticketOf = (c: any): string => c.env?.CKANBAN_TICKET ?? "";
const of = (id: string) => (c: any) => isRun(c) && ticketOf(c).endsWith(`/${id}`);

/**
 * The board's paths, ids and test settings in a recorded value, replaced by stable names: ids are numbered by kind
 * in the order they first appear (the same ticket or session keeps its name across calls).
 */
function normaliser() {
  const seen = new Map<string, string>();
  const count = new Map<string, number>();
  const name = (kind: string) => (m: string) => {
    const key = `${kind}|${m}`;
    if (!seen.has(key)) {
      count.set(kind, (count.get(kind) ?? 0) + 1);
      seen.set(key, `<${kind} ${count.get(kind)}>`);
    }
    return seen.get(key)!;
  };
  const both = (p: string, label: string): [string, string][] => [[realpathSync(p), label], [p, label]];
  // Longest first: the daemon's folders and this test's are inside the system temp folder, the repo may be too.
  const paths = [
    ...both(DAEMON_CMD[0], "<server>"), ...both(REPO, "<repo>"), ...both(dirname(d.home), "<daemon>"), ...both(root, "<test>"), ...both(tmpdir(), "<tmp>"),
  ].sort((a, b) => b[0].length - a[0].length);
  const str = (x: string): string => {
    let t = x.split(d.env.PATH).join("<daemon PATH>");
    for (const [p, label] of paths) t = t.split(p).join(label);
    // A run's own temp folder: <root>/<server key>/<board>-<ticket>-<random>.
    t = t.replace(/(<daemon>\/run-temp\/)[^/]+\/(.+)-[0-9a-f]{8}$/, "$1<server key>/$2-<random>");
    t = t.split(String(d.port)).join("<port>").split(String(d.remotePort)).join("<remote port>").split(String(d.cfPort)).join("<cf port>");
    return t
      // A run's secret for its board browsers (`browser-mcp --claim`): new each run.
      .replace(/^[0-9a-f]{48}$/, "<browser secret>")
      // A schedule's last browser pages folder (`browser-mcp --pages`): its schedule id is new each test.
      .replace(/(?<=schedule-pages\/)[0-9a-z]+$/, name("schedule"))
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, name("session"))
      .replace(/\b[tsj]_\d{8}_[a-z0-9]{4}\b/g, name("ticket"))
      .replace(/\b[a-z]_[0-9a-z]{6,}\b/g, name("id"))
      .replace(/(?<=\/)[0-9a-z]{12,}\b/g, name("key"))
      .replace(/(?<=\/chats\/)[0-9a-z]{8}(?=\/outputs$)/, name("chat"))
      // A quick chat: <board>/<8 letters and digits>.
      .replace(/(?<=^[a-z]+\/)[0-9a-z]{8}$/, name("chat"));
  };
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") return str(v);
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return (call: any) => {
    const args: unknown[] = [];
    for (let i = 0; i < call.args.length; i++) {
      const a = call.args[i];
      const prev = call.args[i - 1];
      if (prev === "--append-system-prompt" || prev === "--system-prompt") args.push("<system prompt>");
      else if (prev === "--mcp-config" || prev === "--settings" || prev === "--json-schema") args.push({ json: walk(JSON.parse(a)) });
      else args.push(walk(a));
    }
    const env: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(call.env ?? {})) {
      // The test daemons' own switch (daemon.ts); no real daemon has it.
      if (k === "CKANBAN_AI_TOOLS") continue;
      if (v === null) env[k] = null;
      else if (/TOKEN|SECRET/.test(k)) env[k] = "<secret>";
      // Passed through from the daemon's own environment (the test's settings for it).
      else if (d.env[k] === v && k !== "PATH" && k !== "HOME") env[k] = "<daemon's own>";
      else env[k] = walk(v);
    }
    return { args, cwd: walk(call.cwd), prompt: call.prompt == null ? null : "<prompt>", ...(call.side ? { side: true } : {}), env };
  };
}

/**
 * Runs one kind of launch and keeps the calls `pick` chooses from the ones made meanwhile. The board also starts
 * calls of its own on the side (a context check after each run, side calls naming a ticket, a main ticket woken by its
 * tool ticket's result) whose timing varies: `pick` leaves those out by who the call is for.
 */
async function launch(label: string, go: () => Promise<unknown>, pick: (made: any[]) => any[]) {
  const before = calls().length;
  await go();
  // Calls that come a moment later (a resume after a check, a fork's start) are counted too.
  let n = -1;
  await until(async () => {
    const now = calls().length;
    const same = now === n;
    n = now;
    if (!same) await Bun.sleep(700);
    return same || null;
  }, 20_000, `calls of ${label} to stop`);
  const mine = pick(calls().slice(before));
  expect(mine.length).toBeGreaterThan(0);
  recorded.push({ label, calls: mine });
}

test("every kind of launch: the command line, folder and environment are as recorded", async () => {
  // A ticket's work run in the board's folder itself (no version history): a new session, then resumed.
  const work = await create({ title: "Work", status: "ready" });
  await launch("work run, new session, folder in place", () => settled(d, SLUG, work.id, (t) => t.status === "review"), (m) => m.filter(of(work.id)));
  await launch("work run resumed by a message", () => chatAndWait(work.id, "One more thing."), (m) => m.filter(of(work.id)));

  // The planning chat (Backlog): can't edit files or start a huddle.
  const plan = await create({ title: "Plan", status: "backlog" });
  await launch("planning chat, new session", () => chatAndWait(plan.id, "Hello."), (m) => m.filter(of(plan.id)));
  await launch("planning chat resumed", () => chatAndWait(plan.id, "LONG answer please."), (m) => m.filter(of(plan.id)));

  // Side calls: every caller (simplify, explain, naming, the helper, learning, links) has the same command line and
  // folder; only the prompts differ. Simplify is the one a test can start on demand.
  await launch("side call (simplify a reply)", async () => {
    const entry = await until(async () => {
      const c = (await d.api("GET", tp(plan.id, "/conversation"))).data;
      return c.entries.find((e: any) => e.role === "assistant" && e.kind === "text" && e.text.includes("twenty five")) ?? null;
    }, 10_000, "the long reply");
    const r = await d.api("POST", tp(plan.id, "/simplify"), { uuid: entry.uuid });
    expect(r.status).toBe(200);
  }, (m) => m.filter((c) => c.side && c.args[1] !== "/context").slice(0, 1));
  // The context check forks the chat and asks /context (the board also does this by itself after runs, the same way).
  await launch("context check (/context on a fork of the chat)", async () => {
    const r = await phone(d, "POST", tp(plan.id, "/context"), {});
    expect(r.status).toBe(200);
  }, (m) => m.filter((c) => c.side && c.args[1] === "/context" && ticketOf(c).endsWith(`/${plan.id}`)).slice(0, 1));

  // A main ticket's chat; then its resumed run makes a tool ticket, whose step runs in its own copy.
  const mainTag = s.set("main", [{ summary: "Planned." }, { calls: [{ method: "POST", path: `/api/profiles/${SLUG}/tickets`, body: { title: "Step A", body: "do a", planKey: "a" } }] }]);
  const main = await create({ title: "Feature", body: `The feature. ${mainTag}`, status: "backlog", main: true });
  await launch("main ticket chat", () => chatAndWait(main.id, "Plan the feature."), (m) => m.filter(of(main.id)));
  let tool: any;
  await launch("main ticket resumed; its run makes a tool ticket, whose step runs", async () => {
    const since = Date.now();
    expect((await d.api("PATCH", tp(main.id), { status: "ready" })).status).toBe(200);
    const made = await until(() => (existsSync(join(s.dir, "main.out.jsonl")) ? s.out("main")[0] : null), 20_000, "the tool ticket");
    expect(made.status).toBe(201);
    tool = made.data;
    await until(async () => (await view(d, SLUG, tool.id)).runCount >= 1 || null, 30_000, "the tool ticket's run");
    await ended(tool.id, since);
  }, (m) => [...m.filter(of(main.id)).slice(0, 1), ...m.filter(of(tool.id))]);

  // ask_ticket from the tool ticket's run to the main ticket: a fork of the main ticket's chat, without its identity.
  await launch("ask_ticket (a fork of the asked ticket's chat)", async () => {
    const r = await d.api("POST", tp(tool.id, "/ask"), { target: main.id, question: "What did you plan?" }, { "x-ckanban-run": `${SLUG}/${tool.id}` });
    expect(r.status).toBe(202);
    await until(() => calls().some((c) => isRun(c) && !ticketOf(c) && c.env?.CKANBAN_OUTPUT_DIR?.includes(main.id)) || null, 20_000, "the ask fork");
  }, (m) => m.filter((c) => isRun(c) && !ticketOf(c) && c.env?.CKANBAN_OUTPUT_DIR?.includes(main.id)));

  // Quick chats (the board's ask box): a new chat, then a second message.
  const chats = `/api/profiles/${SLUG}/chats`;
  let chatId = "";
  const chatIdle = () => until(async () => {
    const c = (await d.api("GET", `${chats}/${chatId}`)).data;
    return c && !c.running && c.started ? c : null;
  }, 20_000, "the quick chat's reply");
  const quick = (m: any[]) => m.filter((c) => isRun(c) && c.env?.CKANBAN_QUICK_CHAT);
  await launch("quick chat, new", async () => {
    const r = await phone(d, "POST", chats, { text: "What is in this folder?" });
    expect(r.status).toBeLessThan(300);
    chatId = r.data.id;
    await chatIdle();
  }, quick);
  await launch("quick chat, next message", async () => {
    expect((await phone(d, "POST", `${chats}/${chatId}/messages`, { text: "And then?" })).status).toBeLessThan(300);
    await Bun.sleep(300);
    await chatIdle();
  }, quick);

  // A board with version history: the run works in a copy of the folder; the done check fails once and resumes it.
  const tag = s.set("check", [{ files: { "a.txt": "a\n" } }, { files: { "ok.txt": "ok\n" } }]);
  const checked = await create({ title: "Checked", body: `x ${tag}`, status: "ready" }, GIT);
  await launch("work run in a copy of the folder, then the done check's resume",
    () => settled(d, GIT, checked.id, (t) => t.status === "review" && (t.doneChecks ?? []).length >= 2, 60_000), (m) => m.filter(of(checked.id)));

  // A schedule's run: a new ticket the schedule makes.
  const known = new Set([work.id, plan.id, main.id, tool.id].map((id) => `${SLUG}/${id}`));
  await launch("schedule run", async () => {
    const sched = await d.api("POST", `/api/profiles/${SLUG}/schedules`, { name: "Daily", title: "Daily check", body: "Check.", cron: "0 9 * * 1" });
    expect(sched.status).toBeLessThan(300);
    const before = calls().length;
    expect((await d.api("POST", `/api/profiles/${SLUG}/schedules/${sched.data.id}/run`, {})).status).toBeLessThan(300);
    await until(() => calls().slice(before).some((c) => isRun(c) && ticketOf(c).startsWith(`${SLUG}/`) && !known.has(ticketOf(c))) || null, 20_000, "the schedule's run");
    await until(async () => ((await d.api("GET", T())).data as any[]).every((t) => !t.running) || null, 30_000, "the schedule's run to end");
  }, (m) => m.filter((c) => isRun(c) && ticketOf(c).startsWith(`${SLUG}/`) && !known.has(ticketOf(c))));

  // A huddle helper (last: the huddle goes on waking people after this).
  await launch("huddle helper", async () => {
    const r = await d.api("POST", `/api/profiles/${SLUG}/huddles`, { ticketId: work.id, roster: [{ preset: "reviewer" }] });
    expect(r.status).toBe(201);
    await until(() => calls().some((c) => c.env?.CKANBAN_HUDDLE_AGENT) || null, 30_000, "the helper's run");
  }, (m) => m.filter((c) => isRun(c) && c.env?.CKANBAN_HUDDLE_AGENT).slice(0, 1));

  const norm = normaliser();
  const got = recorded.map((r) => ({ label: r.label, calls: r.calls.map(norm) }));
  if (UPDATE) {
    writeFileSync(GOLDEN, JSON.stringify(got, null, 2) + "\n");
    console.log(`recorded ${GOLDEN}`);
    return;
  }
  expect(existsSync(GOLDEN)).toBe(true);
  const want = JSON.parse(readFileSync(GOLDEN, "utf8"));
  // One kind at a time, so a difference names its launch.
  expect(got.map((g) => g.label)).toEqual(want.map((w: any) => w.label));
  for (let i = 0; i < got.length; i++) expect(got[i]).toEqual(want[i]);
}, 300_000);
