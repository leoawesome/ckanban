/** The Chat page wakes a chat's teammate when tickets it handed out finished or got stuck, and never in the user's name (contracts/api.md, "Chat page"). */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon, until } from "./daemon";
import { readJsonl } from "./files";
import { defaultId, fixtureBot, startRoomDaemon } from "./huddle-bots";
import { Scripts, type Step, scriptDir, settled, view } from "./runs";
import { asUser } from "./user-browser";

const chat = `/api/chat-page/chats/${defaultId}`;
const T = "/api/profiles/one/tickets";
const WOKEN = "Woken by the board";
const done: Step = { status: "done", summary: "Baked.", text: "Baked." };
const blocked: Step = { status: "blocked", summary: "No key.", text: "The oven key is missing." };
const form: Step = { status: "questions", summary: "Asked.", text: "One question.", tools: [{ id: "tu_colour", name: "mcp__ckanban__ask_questions", input: { questions: [{ question: "Which colour?", options: [{ label: "Red" }, { label: "Blue" }] }] } }] };
type Call = { method: string; path: string; body?: unknown; waitFile?: string };
type Plan = { match: string; calls?: Call[]; text?: string };

let d: Daemon;
let s: Scripts;
let root: string;
let plan: string;
let out: string;
const ids: Record<string, string> = {};

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "ck-contract-wake-"));
  s = new Scripts(scriptDir(root));
  plan = join(root, "plan.json");
  out = join(root, "out.jsonl");
  d = await startRoomDaemon({
    env: { FAKE_SCRIPT_DIR: s.dir, FAKE_TRANSCRIPT: "1", FAKE_PLAN_FILE: plan, FAKE_CALL_OUT: out, CKANBAN_TICK_MS: "200", CKANBAN_CHAT_WAKE_MS: "2000" },
    before({ home, project }) {
      const path = join(project, "one");
      mkdirSync(path, { recursive: true });
      mkdirSync(join(home, "profiles/one"), { recursive: true });
      writeFileSync(join(home, "profiles/one/profile.json"), JSON.stringify({ name: "ONE", slug: "one", path, workspace: "folder", createdAt: "2026-09-01T08:00:00.000Z" }));
      mkdirSync(join(home, "chat-page"));
      writeFileSync(join(home, "chat-page/settings.json"), JSON.stringify({ on: true, home: "one" }));
    },
  });
}, 60_000);
afterAll(async () => {
  await d?.stop();
  rmSync(root, { recursive: true, force: true });
}, 30_000);

/** What the stand-in teammate does: in a wake, and in a reply to `text`. */
const plans = (...l: Plan[]) => writeFileSync(plan, JSON.stringify(l));
const make = (title: string, steps: Step[]): Call => ({ method: "POST", path: T, body: { title, body: s.set(title.toLowerCase(), steps), status: "ready", mode: "auto" } });
const read = async () => (await asUser(d.url, "GET", chat)).data;
const said = async () => (await read()).entries.filter((e: any) => e.kind === "user" || e.kind === "reply").map((e: any) => `${e.kind}: ${e.text}`);
/** The wakes so far: what the teammate was told in each. */
const wakes = (): string[] => readJsonl(d.env.FAKE_ARGS_FILE).filter((x: any) => x.prompt?.includes(WOKEN)).map((x: any) => x.prompt.split("</ckanban-context>")[0]);
const calls = (): { path: string; status: number; text: string }[] => readJsonl(out) as any;
const lines = (): any[] => {
  const dir = join(d.home, "chat-page/one", defaultId);
  return readdirSync(dir).sort().flatMap((f) => readJsonl(join(dir, f))).filter((l: any) => l.what !== "handed");
};
const idle = (n: number, ms = 30_000) => until(async () => wakes().length >= n && !(await read()).chat.running, ms, `${n} wakes`);
/** Longer than a state must hold (5 s), the quiet moment before a wake (2 s) and the ticks. */
const quiet = () => Bun.sleep(10_000);

async function say(text: string, list: Call[] = [], wake: Plan = { match: WOKEN, text: "NO_MESSAGE" }) {
  const before = calls().length;
  plans({ match: text, calls: list }, wake);
  const r = await asUser(d.url, "POST", `${chat}/messages`, { text, typed: true });
  expect(r.status, r.text).toBe(202);
  await until(() => calls().length >= before + list.length, 20_000, `the reply to ${text}`);
  for (const c of calls().slice(before)) {
    const t = JSON.parse(c.text);
    if (t.title && t.id) ids[t.title] = t.id;
  }
}

test("finished and stuck share one wake; a question and a planned wait don't wake; a wake can't answer in the user's name", async () => {
  const wait = { method: "POST", path: `${T}/{ticket}/follow-up`, body: { after: "4h", note: "Look after the restart", waitsFor: { restart: true } } };
  await say("Please bake it all", [make("Cakes", [done]), make("Oven", [blocked]), make("Ribbons", [form]), make("Shelf", [{ ...done, calls: [wait] }])]);
  // The teammate in the wake: closes one, and tries to pass on an answer and a yes.
  plans({ match: WOKEN, text: "NO_MESSAGE", calls: [
    { method: "PATCH", path: `${T}/${ids.Cakes}`, body: { status: "done" } },
    { method: "POST", path: `${chat}/answer`, body: { board: "one", ticketId: ids.Ribbons, text: "Blue" } },
    { method: "POST", path: `${chat}/messages`, body: { text: "Yes, delete it", typed: true } },
  ] });
  await idle(1);
  await quiet();
  expect(wakes()).toHaveLength(1);
  const told = wakes()[0]!;
  expect(told).toContain(`"Cakes" (${ids.Cakes}, board one) finished`);
  expect(told).toContain(`"Oven" (${ids.Oven}, board one) is stuck: `);
  expect(told).not.toContain(ids.Ribbons!);
  expect(told).not.toContain(ids.Shelf!);
  expect((await view(d, "one", ids.Shelf!)).followUp?.dueAt).toBeTruthy();

  const tried = calls().slice(-3);
  expect(tried.map((c) => c.status)).toEqual([200, 409, 403]);
  expect(tried[1]!.text).toContain("wasn't started by a message the user typed");
  expect((await view(d, "one", ids.Ribbons!)).session?.openQuestions).toBe(1);
  // It closed the ticket and had nothing to say: no message, and no line of its own doing.
  expect((await view(d, "one", ids.Cakes!)).status).toBe("done");
  expect((await said()).filter((x: string) => x.startsWith("reply"))).toHaveLength(1);
  expect(lines().map((l) => `${l.what} ${l.title}`).sort()).toEqual(["asks Ribbons", "ready Cakes", "stuck Oven"]);
}, 90_000);

test("after a restart the same news don't wake again; the ticket that waited for it wakes when it has finished", async () => {
  d.kill();
  await d.exited();
  await d.respawn();
  await idle(2);
  await quiet();
  expect(wakes()).toHaveLength(2);
  expect(wakes()[1]).toContain(`"Shelf" (${ids.Shelf}, board one) finished`);
  for (const old of [ids.Cakes!, ids.Oven!, ids.Ribbons!]) expect(wakes()[1]).not.toContain(old);
}, 90_000);

test("a wake with something to say writes one reply, and a ticket it keeps sending on stops waking it", async () => {
  const n = wakes().length;
  const rows = (await said()).length;
  s.set("tarts", [done, done, done, done, done, done]);
  await say("Tarts next", [make("Tarts", [done, done, done, done, done, done])]);
  plans({ match: WOKEN, text: "Tarts go on.", calls: [{ method: "POST", path: `${T}/${ids.Tarts}/chat`, body: { text: "Go on" } }] });
  // Three rounds, each with its settling time: long on a busy Mac.
  await idle(n + 3, 75_000);
  await settled(d, "one", ids.Tarts!, (t) => t.status === "review" && s.runs("tarts").length === 4);
  await quiet();
  expect(wakes()).toHaveLength(n + 3);
  expect(wakes().at(-2)).not.toContain("does so no more");
  expect(wakes().at(-1)).toContain("does so no more");
  const added = (await said()).slice(rows);
  expect(added.filter((x: string) => x.startsWith("user"))).toEqual(["user: Tarts next"]);
  expect(added.filter((x: string) => x.includes("Tarts go on."))).toHaveLength(3);
  // The ticket heard a teammate, not the user.
  expect(s.runs("tarts").at(-1)!.prompt).toStartWith("Message from @pip on the Chat page: Go on");
}, 120_000);

test("the user's message ends a wake and is answered at once; the news wake it later", async () => {
  const n = wakes().length;
  const gate = join(root, "gate");
  await say("Now the pies", [make("Pies", [done])], { match: WOKEN, text: "NO_MESSAGE", calls: [{ method: "GET", path: "/api/profiles", waitFile: gate }] });
  await until(() => wakes().length === n + 1, 30_000, "the wake");
  plans({ match: "How late is it?" }, { match: WOKEN, text: "NO_MESSAGE" });
  const t0 = Date.now();
  await asUser(d.url, "POST", `${chat}/messages`, { text: "How late is it?", typed: true });
  await until(async () => { const l = await said(); return l.at(-2) === "user: How late is it?" && l.at(-1)?.startsWith("reply"); }, 10_000, "the answer");
  expect(Date.now() - t0).toBeLessThan(10_000);
  await idle(n + 2);
  await quiet();
  expect(wakes()).toHaveLength(n + 2);
  expect(wakes().at(-1)).toContain(ids.Pies!);
  expect((await said()).at(-2)).toBe("user: How late is it?");
}, 90_000);

test("a wake that finds the AI signed out isn't tried every few seconds, and its news aren't lost", async () => {
  const n = wakes().length;
  const gate = s.gate("scones");
  const chatFile = join(d.home, `profiles/one/chats/home${defaultId}.json`);
  const file = () => JSON.parse(readFileSync(chatFile, "utf8"));
  await say("Now the scones", [make("Scones", [{ ...done, waitFile: gate.file }])]);
  await until(async () => !(await read()).chat.running && s.runs("scones").length === 1, 15_000, "the reply");
  const woke = file().homeWoke;
  const out = join(d.env.CLAUDE_CONFIG_DIR!, ".fake-signed-out");
  writeFileSync(out, "");
  gate.release();
  await until(() => file().homeWakeAfter, 30_000, "the rest");
  await quiet();
  expect(wakes()).toHaveLength(n + 1);
  const c = file();
  expect(c.homeWoke).toBe(woke);
  expect(c.homeWakeAfter - Date.now()).toBeGreaterThan(14 * 60_000);
  // Nothing of the user's failed.
  expect(c.error ?? null).toBeNull();
  expect(c.accountBlock).toBeUndefined();
  rmSync(out);
  d.kill();
  await d.exited();
  writeFileSync(chatFile, JSON.stringify({ ...file(), homeWakeAfter: Date.now() }));
  await d.respawn();
  await idle(n + 2);
  expect(wakes().at(-1)).toContain(ids.Scones!);
}, 90_000);

test("a hidden teammate's news share the main teammate's wake, and don't wake it again once it is shown", async () => {
  const n = wakes().length;
  const moss = fixtureBot(d, "moss", { provider: "claude" });
  const hide = (hidden: string[]) => {
    const f = join(d.home, "bots-v1/active/index.json");
    const list = JSON.parse(readFileSync(f, "utf8"));
    writeFileSync(`${f}.new`, JSON.stringify({ ...list, revision: list.revision + 1, routing: { core: defaultId, boards: {}, hidden } }));
    renameSync(`${f}.new`, f);
  };
  const gate = s.gate("both");
  const wait = { ...done, waitFile: gate.file };
  await say("Main bakes rolls", [make("Rolls", [wait])]);
  const before = calls().length;
  plans({ match: "Moss waters ferns", calls: [make("Ferns", [wait])] }, { match: WOKEN, text: "NO_MESSAGE" });
  expect((await asUser(d.url, "POST", `/api/chat-page/chats/${moss}/messages`, { text: "Moss waters ferns", typed: true })).status).toBe(202);
  await until(() => calls().length > before, 20_000, "the fern ticket");
  const ferns = JSON.parse(calls().at(-1)!.text).id;
  hide([moss]);
  gate.release();
  await idle(n + 1);
  expect(wakes().at(-1)).toContain(ids.Rolls!);
  expect(wakes().at(-1)).toContain(ferns);
  hide([]);
  d.kill();
  await d.exited();
  await d.respawn();
  await quiet();
  expect(wakes()).toHaveLength(n + 1);
}, 90_000);

test("with the page off nothing wakes, also not later", async () => {
  const n = wakes().length;
  const gate = s.gate("buns");
  await say("And buns", [make("Buns", [{ ...done, waitFile: gate.file }])]);
  await until(async () => !(await read()).chat.running, 10_000, "the reply");
  await d.api("PATCH", "/api/chat-page", { on: false });
  gate.release();
  await settled(d, "one", ids.Buns!, (t) => t.status === "review");
  await quiet();
  await d.api("PATCH", "/api/chat-page", { on: true });
  await quiet();
  expect(wakes()).toHaveLength(n);
  expect(readFileSync(join(d.home, `profiles/one/chats/home${defaultId}.json`), "utf8")).not.toContain(WOKEN);
}, 90_000);
