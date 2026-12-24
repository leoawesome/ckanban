// Outside-in contract: a ticket's AI settings (model, effort, ultracode, chrome, browsers) can be saved at any time.
// The reply in progress keeps the settings it started with, also when the board runs it again (its done check failed)
// or a message goes into it; the next reply starts with the new ones throughout. Another AI still waits for the end of
// the work, since its new chat starts from a summary of it. Plain browser ids work like {kind, id, note} on every path.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon, until } from "./daemon";
import { parseTicketFile, readJsonl } from "./files";
import { startAgentDaemon as startDaemon } from "./huddle-bots";
import { type Mcp, startMcp } from "./mcp";
import { Scripts, running, scriptDir, settled, view } from "./runs";
import { asUser, MANY_USER_REQUESTS_MS } from "./user-browser";

let d: Daemon;
let m: Mcp;
let second = "";
const s = new Scripts(scriptDir(mkdtempSync(join(tmpdir(), "ck-contract-settings-"))));
const SLUG = "live";
const P = `/api/profiles/${SLUG}`;
const T = (id: string) => `${P}/tickets/${id}`;
const user = (method: string, path: string, body?: unknown) => asUser(d.url, method, path, body);
const meta = (id: string) => parseTicketFile(readFileSync(join(d.home, "profiles", SLUG, "tickets", id, "ticket.md"), "utf8")).meta;
const flag = (run: { args: string[] }, name: string) => run.args[run.args.indexOf(name) + 1];
const browsersOf = (run: { args: string[] }) => Object.keys(JSON.parse(flag(run, "--mcp-config")).mcpServers).filter((k) => k.startsWith("browser-")).sort();
const make = async (title: string, tag: string) => {
  const r = await d.api("POST", `${P}/tickets`, { title, body: tag, mode: "auto" });
  expect(r.status).toBe(201);
  const id = r.data.id as string;
  expect((await user("PATCH", T(id), { model: "opus", effort: "high", browsers: [{ kind: "board", id: "everyday" }] })).status).toBe(200);
  return id;
};
const LATER = "Saved. It counts from the next reply; the one in progress keeps its settings.";

beforeAll(async () => {
  d = await startDaemon({ env: { FAKE_SCRIPT_DIR: s.dir, FAKE_TRANSCRIPT: "1", FAKE_ENV_KEYS: "CKANBAN_TICKET,CKANBAN_TEAM_TOKEN" } });
  expect((await d.api("POST", "/api/profiles", { name: "Live", path: d.project })).status).toBe(201);
  await until(async () => (await d.api("GET", "/api/board-browsers")).data.boardBrowsers.length === 1, 15_000, "the Everyday browser");
  second = (await user("POST", "/api/board-browsers", { name: "Berry Best" })).data.added;
  expect((await user("PATCH", P, { browsers: [{ kind: "board", id: "everyday" }, { kind: "board", id: second }] })).status).toBe(200);
  m = await startMcp(d);
}, 60_000);
afterAll(async () => {
  await m?.close();
  await d?.stop();
}, 30_000);

test("settings saved while it works count from the next reply; the reply in progress keeps its own, a second try included", async () => {
  const first = s.gate("first");
  const again = s.gate("again");
  const tag = s.set("mix", [{ files: { "a.txt": "a" }, waitFile: first.file }, { files: { "fixed.txt": "ok" }, waitFile: again.file, summary: "First." }, { summary: "Second." }]);
  const id = await make("Mix", tag);
  expect((await user("PATCH", P, { doneCheck: "test -f fixed.txt" })).status).toBe(200);
  try {
    await d.api("PATCH", T(id), { status: "ready" });
    await until(() => s.runs("mix")[0] || null, 30_000, "the run");
    // Saved at once, for the user and for an AI, and the answer says from when it counts.
    const saved = await user("PATCH", T(id), { model: "sonnet", effort: "low", ultracode: false, browsers: [{ kind: "board", id: second }] });
    expect([saved.status, saved.data.error ?? null]).toEqual([200, null]);
    expect(saved.data).toMatchObject({ running: true, model: "sonnet", effort: "low", ultracode: false, browsers: [{ kind: "board", id: second }] });
    expect((await user("PATCH", T(id), { chrome: null })).status).toBe(200);
    expect((await user("PATCH", T(id), { browsers: [{ kind: "board", id: second }] })).status).toBe(200);
    const byAi = await m.call("update_ticket", { id, effort: "low" });
    expect([byAi.isError, byAi.text]).toEqual([false, expect.stringContaining(LATER)]);
    // The board sends the same work back after its done check failed: still the settings it started with.
    first.release();
    await until(() => s.runs("mix")[1] || null, 30_000, "the second try");
    expect((await d.api("POST", `${T(id)}/chat`, { text: "a word in between" })).status).toBe(202);
    again.release();
    await settled(d, SLUG, id, (x) => x.outcome === "done");
    for (const run of s.runs("mix").slice(0, 2)) {
      expect([flag(run, "--model"), flag(run, "--effort"), browsersOf(run)]).toEqual(["opus", "high", ["browser-everyday"]]);
    }
    // The next reply: the new ones, all of them.
    expect((await d.api("POST", `${T(id)}/chat`, { text: "go on" })).status).toBe(202);
    const next = await until(() => s.runs("mix")[2] || null, 30_000, "the next reply");
    expect([flag(next, "--model"), flag(next, "--effort"), browsersOf(next)]).toEqual(["sonnet", "low", [`browser-${second}`]]);
    await settled(d, SLUG, id);
    // Idle again: nothing waits, so the answer says nothing about later.
    const idle = await m.call("update_ticket", { id, effort: "medium" });
    expect(idle.text).not.toContain("next reply");
    expect(meta(id).effort).toBe("medium");
  } finally {
    first.release();
    again.release();
    await user("PATCH", P, { doneCheck: null });
  }
}, 90_000);

test("the settings window and /model save while it works too; another teammate or AI waits for the end of the work", async () => {
  const gate = s.gate("desk");
  const id = await make("Desk", s.set("desk", [{ waitFile: gate.file }, {}]));
  try {
    const opened = await view(d, SLUG, id);
    await d.api("PATCH", T(id), { status: "ready" });
    await running(d, SLUG, id);
    await until(() => s.runs("desk")[0] || null, 30_000, "the run");
    const who = opened.desk.who;
    // The page's own check of what was open: a working ticket's file changes all the time, so only the settings count.
    const expected = { updatedAt: opened.updatedAt, who, ai: "claude", sessionRevision: null, model: "opus", effort: "high", ultracode: null };
    const saved = await d.api("POST", `${T(id)}/desk/settings`, { who, model: "sonnet", effort: "low", expected });
    expect([saved.status, saved.data.error ?? null]).toEqual([200, null]);
    expect(saved.data).toMatchObject({ running: true, model: "sonnet", effort: "low" });
    expect((await d.api("POST", `${T(id)}/desk/settings`, { who, model: "haiku", effort: "low", expected })).status).toBe(409);
    const notice = (await d.api("POST", `${T(id)}/chat`, { text: "/effort medium" })).data;
    expect(notice).toMatchObject({ running: true, effort: "medium", notice: "Effort set to medium for this ticket, from the next reply." });
    const codex = (await d.api("GET", `${P}/teammates`)).data.teammates.find((t: any) => t.runsOn.ai === "codex").name;
    const other = await d.api("POST", `${T(id)}/desk/settings`, { who: codex, model: null, effort: null });
    expect(other.status).toBe(409);
    expect(other.data.error).toContain("summary of the finished work");
    expect((await user("PATCH", T(id), { provider: "codex" })).status).toBe(409);
    expect(await view(d, SLUG, id)).toMatchObject({ running: true, model: "sonnet", effort: "medium", conversationProvider: "claude" });
  } finally {
    gate.release();
  }
  await settled(d, SLUG, id);
}, 60_000);

test("a plain browser id works like {kind, id} for a ticket and a schedule; one outside the list is still refused", async () => {
  const gate = s.gate("ids");
  const worker = await make("Ids", s.set("ids", [{ waitFile: gate.file }]));
  const id = await make("Picked", s.set("picked", [{}]));
  const want = [{ kind: "board", id: second }];
  // Only the user and a live run may pick browsers: the tools run as a working ticket's run, with its pass.
  await d.api("PATCH", T(worker), { status: "ready" });
  const own = await until(() => readJsonl(d.env.FAKE_ARGS_FILE).find((c: any) => c.env?.CKANBAN_TICKET === `${SLUG}/${worker}` && c.env.CKANBAN_TEAM_TOKEN) ?? null, 30_000, "its run");
  const run = await startMcp(d, { env: own.env });
  try {
    const plain = await run.call("update_ticket", { id, browsers: [second] });
    expect([plain.isError, plain.text]).toEqual([false, expect.stringContaining("Updated")]);
    expect(meta(id).browsers).toEqual(want);
    expect((await run.call("update_ticket", { id, browsers: [{ kind: "board", id: "everyday", note: "for the shop" }] })).isError).toBe(false);
    expect(meta(id).browsers).toEqual([{ kind: "board", id: "everyday", note: "for the shop" }]);
    const gone = await run.call("update_ticket", { id, browsers: ["nope"] });
    expect([gone.isError, gone.text]).toEqual([true, expect.stringContaining('There is no board browser "nope"')]);
    const base = { name: "Post", title: "Post {date}", body: "x", cron: "0 3 * * *" };
    const made = await run.call("create_schedule", { ...base, browsers: [second] });
    expect([made.isError, made.text]).toEqual([false, expect.stringContaining("Created schedule")]);
    const sid = made.text.match(/^Created schedule (\w+)/)![1];
    expect((await run.call("update_schedule", { id: sid, browsers: ["everyday", second] })).isError).toBe(false);
    expect((await d.api("GET", `${P}/schedules`)).data.find((x: any) => x.id === sid).browsers).toEqual([{ kind: "board", id: "everyday" }, ...want]);
    // An empty list is "nothing picked": the ticket follows the board's list again, as the tool's text says.
    expect((await run.call("update_ticket", { id, browsers: [] })).isError).toBe(false);
    expect(meta(id).browsers ?? null).toBeNull();
    await d.api("PATCH", T(id), { status: "ready" });
    const empty = await until(() => s.runs("picked")[0] || null, 30_000, "the run with an empty list");
    expect(browsersOf(empty)).toEqual(["browser-everyday", `browser-${second}`].sort());
    await settled(d, SLUG, id);
    // The board's list still decides.
    expect((await user("PATCH", P, { browsers: [{ kind: "board", id: "everyday" }] })).status).toBe(200);
    const outside = await run.call("update_ticket", { id, browsers: [second] });
    expect([outside.isError, outside.text]).toEqual([true, expect.stringContaining("isn't on the Live board's browser list")]);
  } finally {
    await run.close();
    gate.release();
  }
}, MANY_USER_REQUESTS_MS);
