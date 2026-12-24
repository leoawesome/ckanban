// Outside-in contract: the teammate that watches the alerts goes by its @handle everywhere, never by its permanent
// 32-character code (which stays in `by.name`, where the page finds its face); and a night alert is only asked about in
// the morning when the user hadn't just written to a ticket themselves (`nightWokeAt` in helper-state.json).
//
// The stub `claude` here answers the watching AI's side call: every new wait is urgent. Everything else is the usual
// fake. No alert leaves the Mac: the only channel is the Mac banner, which is a stub.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon, FAKE_CLAUDE, startDaemon, until } from "./daemon";

const CODE = /[0-9a-f]{32}/;
const B = "/api/profiles/red";
let d: Daemon;
let dir = "";
const json = (path: string) => (existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null);
const state = () => json(join(d.home, "helper-state.json"));
const messages = (): any[] => json(join(d.home, "messages.json"))?.messages ?? [];
const helper = async () => (await d.api("GET", "/api/helper")).data;
/** The system prompts and questions of the watching AI's calls. */
const calls = (): { args: string; prompt: string }[] =>
  existsSync(join(dir, "calls.jsonl")) ? readFileSync(join(dir, "calls.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "ck-contract-alerts-"));
  writeFileSync(join(dir, "plan.json"), JSON.stringify([
    { match: "URGENT-ASK", status: "questions", text: "I asked something urgent.", tools: [{ name: "mcp__ckanban__ask_questions", input: {
      questions: [{ question: "Can I go ahead with the payment?", options: [{ label: "Yes" }, { label: "No" }], multiSelect: false }],
      urgent: true, why: "the customer waits",
    } }] },
  ]));
  const watcher = `#!${process.execPath}
const args = process.argv.slice(2);
if (!args.join(" ").includes("You watch the alerts")) {
  const p = Bun.spawn([process.execPath, ${JSON.stringify(FAKE_CLAUDE)}, ...args], { stdin: "inherit", stdout: "inherit", stderr: "inherit" });
  for (const s of ["SIGTERM", "SIGINT"]) process.on(s, () => p.kill(s));
  process.exit(await p.exited);
}
const prompt = await Bun.stdin.text();
require("node:fs").appendFileSync(${JSON.stringify(join(dir, "calls.jsonl"))}, JSON.stringify({ args: args.join(" "), prompt }) + "\\n");
const text = prompt || args.join(" ");
const at = text.indexOf('{"now"');
const items = JSON.parse(text.slice(at, text.lastIndexOf("}") + 1)).items.filter((i) => i.told === "no");
const result = JSON.stringify({ sends: items.map((i) => ({ level: "urgent", oneLine: "Pay for " + i.ticket, why: "x", itemKeys: [i.key], escalation: [{ channel: "mac", afterMin: 0 }] })), nextWakeIn: 30, notes: "", log: "sent" });
process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result, structured_output: JSON.parse(result), total_cost_usd: 0.002, session_id: "side" }) + "\\n");
`;
  d = await startDaemon({
    env: { FAKE_PLAN_FILE: join(dir, "plan.json") },
    stubs: { claude: watcher },
    before: ({ home }) => {
      // It is night now, for four more hours, and the user said alerts may wake them.
      const clock = (h: number) => `${String((new Date().getHours() + h + 24) % 24).padStart(2, "0")}:00`;
      writeFileSync(join(home, "helper.json"), JSON.stringify({ night: { start: clock(-1), end: clock(4) }, nightOptIn: true }));
      writeFileSync(join(home, "helper-state.json"), JSON.stringify({ helloSentAt: new Date().toISOString() }));
    },
  });
  await until(() => existsSync(join(d.home, "bots-v1/active/index.json")), 30_000, "bot list");
  const path = join(d.project, "red");
  mkdirSync(path);
  await d.api("POST", "/api/profiles", { name: "red", path });
  const made = await d.api("POST", `${B}/teammates/first`, { ai: "claude", name: "claude" });
  expect(made.status, made.text).toBeLessThan(300);
  await until(async () => (await helper())?.by?.name, 30_000, "somebody does the alerts job");
}, 90_000);

afterAll(async () => {
  await d?.stop();
  rmSync(dir, { recursive: true, force: true });
}, 30_000);

/** A ticket whose first run asks something urgent; done once its urgent alert went out. */
async function alertFor(title: string) {
  const t = await d.api("POST", `${B}/tickets`, { title, body: "URGENT-ASK", status: "ready" });
  expect(t.status, t.text).toBe(201);
  await until(() => messages().some((m) => m.level === "urgent" && m.oneLine === `Pay for ${title}`), 60_000, `the alert for ${title}`);
}

test("the line, the AI's own prompt and the question go by the handle, and a night alert after the user's own message isn't a wake-up", async () => {
  const s = await helper();
  expect(s.on).toBe(true);
  expect(s.by.name).toMatch(CODE);
  expect(s.by).not.toHaveProperty("handle");
  expect(s.line).toStartWith("@claude is watching, ");

  // The user wrote to another ticket a moment ago: the alert goes out, but it woke nobody.
  const quiet = await d.api("POST", `${B}/tickets`, { title: "Quiet", body: "", status: "backlog" });
  const chat = `${B}/tickets/${quiet.data.id}/chat`;
  expect((await d.api("POST", chat, { text: "go on" }, { "x-ckanban-source": "ui" })).status).toBe(202);
  await alertFor("the first bill");
  await until(() => state()?.lastOkAt, 10_000, "the first look is saved");
  expect(state().nightWokeAt ?? null).toBeNull();
  expect(calls().at(-1)!.args).toContain("You are @claude. You watch the alerts");
  expect(calls().every((c) => !c.args.includes(s.by.name))).toBe(true);

  // After a restart that time isn't known, and an AI outside the board isn't the user: this alert may have woken them.
  d.kill();
  await d.exited();
  // The watching AI looks at most once a minute; the test doesn't wait for that.
  writeFileSync(join(d.home, "helper-state.json"), JSON.stringify({ ...state(), lastRunAt: null }));
  await d.respawn();
  await until(async () => (await helper())?.by?.name, 30_000, "somebody does the alerts job again");
  expect((await d.api("POST", chat, { text: "hello" }, { "x-ckanban-source": "outside:claude-code" })).status).toBe(202);
  await alertFor("the second bill");
  await until(() => state()?.nightWokeAt, 10_000, "the wake-up is kept");
  expect(state().nightWokeFor).toBe("Pay for the second bill");
}, 120_000);

test("a renamed teammate is named by its new handle, with the same code for its face", async () => {
  const { by } = await helper();
  const revision = (await d.api("GET", `${B}/teammates`)).data.coreRevision;
  const r = await d.api("POST", `${B}/teammates/manage`, { action: "rename", scope: "global", name: by.name, newName: "scout", revision });
  expect(r.status, r.text).toBe(200);
  const s = await helper();
  expect(s.line).toStartWith("@scout is watching, ");
  expect(s.by.name).toBe(by.name);
}, 60_000);
