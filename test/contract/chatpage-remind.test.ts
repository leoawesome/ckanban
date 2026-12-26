/** The Chat page's one-time reminders: set by the teammate in its reply, then a line in that chat and a phone alert, with no AI (contracts/api.md, "Jobs"). */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Daemon, until } from "./daemon";
import { readJsonl } from "./files";
import { defaultId, fixtureBot, startRoomDaemon } from "./huddle-bots";
import { type Mcp, startMcp } from "./mcp";
import { asUser } from "./user-browser";

let d: Daemon;
let chat: Mcp;
/** What went out on the web address channel, the one a test can listen to. */
const alerts: { title: string; label: string; url: string; kind: string }[] = [];
const hook = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(r) { alerts.push(await r.json() as any); return new Response("ok"); } });
const CHAT = `/api/chat-page/chats/${defaultId}`;
const HOME = "/api/profiles/one/jobs";
const jobFile = (id: string) => join(d.home, "profiles/one/jobs", `${id}.json`);
const lines = async (text: string) => {
  const dir = join(d.home, "chat-page/one", defaultId);
  const month = new Date().toISOString().slice(0, 7);
  const f = join(dir, `${month}.jsonl`);
  return (existsSync(f) ? readJsonl(f) : []).filter((l: any) => l.what === "reminder" && l.text.includes(text)) as any[];
};
const sent = (text: string) => alerts.filter((a) => a.label.includes(text));
const soon = (ms: number) => new Date(Date.now() + ms).toISOString();
const get = async (id: string) => (await d.api("GET", `${HOME}/${id}`)).data;
const over = (id: string, state = "done") => until(async () => { const j = await get(id); return j.state === state ? j : null; }, 20_000, `reminder ${id} to be ${state}`);
const set = async (text: string, at: string, args = {}) => {
  const r = await chat.call("schedule_job", { at, action: { kind: "reminder", text }, ...args });
  expect(r.isError, r.text).toBe(false);
  return { id: /Reminder (\w+) is set for/.exec(r.text)![1], answer: r.text };
};
/** A reminder as the board saves it, written while it is off. */
const saved = (id: string, text: string, o: Record<string, unknown>) => {
  mkdirSync(join(d.home, "profiles/one/jobs"), { recursive: true });
  const now = new Date().toISOString();
  writeFileSync(jobFile(id), JSON.stringify({ id, name: text, at: now, action: { kind: "reminder", text }, state: "scheduled", sourceTicketId: null, createdAt: now, updatedAt: now, firedAt: null, result: null, chat: { bot: defaultId, name: "Pip" }, ...o }));
};
const restart = async (between: () => void) => {
  d.kill();
  await d.exited();
  between();
  await d.respawn();
};

beforeAll(async () => {
  d = await startRoomDaemon({
    env: { CKANBAN_TICK_MS: "300", FAKE_MODE: "slow", FAKE_ENV_PREFIXES: "CKANBAN_TEAM_TOKEN,CKANBAN_QUICK_CHAT" },
    before({ home, project }) {
      for (const slug of ["one", "two"]) {
        mkdirSync(join(home, "profiles", slug), { recursive: true });
        writeFileSync(join(home, "profiles", slug, "profile.json"), JSON.stringify({ name: slug.toUpperCase(), slug, path: project, baseBranch: "main", createdAt: `2026-09-0${slug === "one" ? 1 : 2}T08:00:00.000Z` }));
      }
      // Alerts about tickets are all off: a reminder comes anyway.
      const off = Object.fromEntries(["questions", "review", "blocked", "failed", "limit", "message", "proposal", "huddle"].map((k) => [k, false]));
      writeFileSync(join(home, "notify.json"), JSON.stringify({ webhookUrl: `http://127.0.0.1:${hook.port}/hook`, format: "json", mac: false, push: false, helper: false, kinds: off }));
    },
  });
  expect((await d.api("PATCH", "/api/chat-page", { on: true, home: "one" })).status).toBe(200);
  expect((await asUser(d.url, "POST", `${CHAT}/messages`, { text: "Remind me to call the printer" })).status).toBe(202);
  const env = await until(() => (existsSync(d.env.FAKE_ARGS_FILE) ? readJsonl(d.env.FAKE_ARGS_FILE).find((c: any) => c.env?.CKANBAN_TEAM_TOKEN && c.env.CKANBAN_QUICK_CHAT)?.env : null), 20_000, "the teammate's reply");
  expect(env.CKANBAN_QUICK_CHAT).toBe(`one/home${defaultId}`);
  chat = await startMcp(d, { env });
}, 60_000);
afterAll(async () => {
  await chat?.close();
  await d?.stop();
  hook.stop(true);
}, 30_000);

test("set, listed, changed and cancelled from the chat; a cancelled one never comes", async () => {
  // Its own board, whichever one it names.
  const { id, answer } = await set("Water the plants", "2099-01-02 17:00", { profile: "two" });
  expect(answer).toMatch(/is set for Fri 2 Jan 17:00 \(in \d+ days\): "Water the plants"/);
  expect(await get(id)).toMatchObject({ name: "Water the plants", action: { kind: "reminder", text: "Water the plants" }, state: "scheduled", sourceTicketId: null, chat: { bot: defaultId, name: "Pip" } });
  expect((await chat.call("list_jobs")).text).toContain(`reminds the user in Pip's chat: "Water the plants"`);
  const changed = await chat.call("update_job", { id, action: { kind: "reminder", text: "Water the roses" } });
  expect(changed.text).toContain("Water the roses");
  // The name was made from the words, so it follows them.
  expect((await get(id)).name).toBe("Water the roses");
  expect((await d.api("PATCH", `${HOME}/${id}`, { action: { kind: "command", command: "true" } })).status).toBe(400);

  const gone = await set("Never this", soon(4_000));
  expect((await chat.call("cancel_job", { id: gone.id })).text).toContain("[cancelled]");
  await chat.call("cancel_job", { id });
  await Bun.sleep(5_000);
  expect((await get(gone.id)).state).toBe("cancelled");
  expect(await lines("Never this")).toEqual([]);
  expect(sent("Never this")).toEqual([]);
}, 40_000);

test("at its time: one line in the chat and one alert that opens it, and no ticket, wait or message", async () => {
  const { id } = await set("Call the printer", soon(1_500));
  const j = await over(id);
  expect(j.firedAt).not.toBeNull();
  await until(() => sent("Call the printer").length, 10_000, "the alert");
  await Bun.sleep(1_000);
  expect((await lines("Call the printer")).map((l) => l.text)).toEqual(["Call the printer"]);
  expect(sent("Call the printer")).toEqual([expect.objectContaining({ title: "Reminder", label: "Call the printer", url: expect.stringMatching(new RegExp(`/#/~chat/${defaultId}$`)) })]);
  const seen = (await asUser(d.url, "GET", CHAT)).data.entries.filter((e: any) => e.kind === "reminder");
  expect(seen).toMatchObject([{ text: "Call the printer" }]);
  expect((await d.api("GET", "/api/profiles/one/tickets")).data).toEqual([]);
  for (const f of ["waits.json", "messages.json"]) expect(existsSync(join(d.home, f)) ? readFileSync(join(d.home, f), "utf8") : "").not.toContain("Call the printer");
}, 40_000);

test("anywhere but in a page chat it is refused, with what fits there", async () => {
  const says = /only be set from a chat on the Chat page.*follow_up.*notify_user/;
  const input = { at: "2099-01-01 10:00", action: { kind: "reminder", text: "No" } };
  const r = await d.api("POST", HOME, input);
  expect(r.status).toBe(403);
  expect(r.data.error).toMatch(says);
  // The chat's name without its pass is only a word.
  expect((await d.api("POST", HOME, input, { "x-ckanban-quick-chat": `one/home${defaultId}` })).status).toBe(403);
  const plain = await startMcp(d);
  try {
    const t = await plain.call("schedule_job", { ...input, profile: "one" });
    expect(t.isError).toBe(true);
    expect(t.text).toMatch(says);
  } finally {
    await plain.close();
  }
  expect((await chat.call("schedule_job", { at: "2020-01-01 10:00", action: input.action })).text).toContain("is in the past");
  expect((await chat.call("schedule_job", { at: input.at, action: { kind: "reminder", text: " " } })).text).toContain("a reminder needs a text");
}, 40_000);

test("due while the board was off: once, and it says when it was due; cut off while telling: once more, one line; told before: never again", async () => {
  const before = sent("Call the printer").length;
  await restart(() => {
    saved("late0001", "Pay the florist", { at: "2026-10-20T14:00:00.000Z" });
    saved("cut00001", "Order the flour", { state: "running", firedAt: new Date().toISOString() });
  });
  const late = await over("late0001");
  await over("cut00001");
  await until(() => sent("Pay the florist").length && sent("Order the flour").length, 10_000, "the alerts");
  await Bun.sleep(1_500);
  expect((await lines("Pay the florist")).map((l) => l.text)).toEqual([expect.stringMatching(/^Pay the florist \(was due \w{3} \d+ Oct \d\d:\d\d\)$/)]);
  expect(sent("Pay the florist")).toHaveLength(1);
  expect(late.when).toContain("ago");
  expect(await lines("Order the flour")).toHaveLength(1);
  // Again after another restart: nothing new.
  await restart(() => {});
  await Bun.sleep(1_500);
  expect(sent("Pay the florist")).toHaveLength(1);
  expect(sent("Order the flour")).toHaveLength(1);
  expect(sent("Call the printer")).toHaveLength(before);
  expect(await lines("Call the printer")).toHaveLength(1);
}, 60_000);

test("a hidden teammate's reminder stands in the main teammate's chat, where the user sees it, and its alert opens that one", async () => {
  let rex = "";
  await restart(() => {
    const moss = fixtureBot(d, "moss", { provider: "claude" });
    rex = fixtureBot(d, "rex", { provider: "claude" });
    const f = join(d.home, "bots-v1/active/index.json");
    const list = JSON.parse(readFileSync(f, "utf8"));
    writeFileSync(f, JSON.stringify({ ...list, routing: { core: defaultId, boards: {}, hidden: [moss] } }));
    saved("hide0001", "Collect the ribbons", { at: soon(4_000), chat: { bot: moss, name: "Moss" } });
  });
  // The main one of this page, which isn't the default teammate.
  expect((await d.api("PATCH", "/api/chat-page", { main: rex })).status).toBe(200);
  await over("hide0001");
  await until(() => sent("Collect the ribbons").length, 10_000, "the alert");
  const page = (await asUser(d.url, "GET", "/api/chat-page")).data;
  expect(page.chats.map((c: any) => c.bot)).toEqual([rex, defaultId]);
  expect(page.chats[0].last).toMatchObject({ what: "reminder", text: "Collect the ribbons" });
  expect(await lines("Collect the ribbons")).toEqual([]);
  expect(sent("Collect the ribbons").map((a) => a.url)).toEqual([expect.stringMatching(new RegExp(`/#/~chat/${rex}$`))]);
  await d.api("PATCH", "/api/chat-page", { main: defaultId });
}, 60_000);

test("with the page off an open reminder still comes; with its board deleted it doesn't", async () => {
  expect((await d.api("PATCH", "/api/chat-page", { on: false })).status).toBe(200);
  await restart(() => saved("off00001", "Lock the shop", { at: soon(3_000) }));
  await over("off00001");
  await until(() => sent("Lock the shop").length, 10_000, "the alert");
  expect(await lines("Lock the shop")).toHaveLength(1);

  await restart(() => {
    saved("del00001", "Feed the cat", { at: soon(3_000) });
    rmSync(join(d.home, "profiles/one"), { recursive: true });
  });
  await Bun.sleep(4_500);
  expect(sent("Feed the cat")).toEqual([]);
  expect(existsSync(join(d.home, "profiles/one"))).toBe(false);
}, 60_000);
