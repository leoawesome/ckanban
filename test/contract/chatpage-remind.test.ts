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

test("one repeat across devices, retries and a restart, undo only while waiting", async () => {
  const words = "Check [Statement](/api/attachments/" + "a".repeat(32) + ".txt)\nThen see https://example.com/orders";
  const first = await set(words, soon(1600));
  await over(first.id);
  const [line] = await lines("Check [Statement]");
  expect(line.actionable).toBe(true);
  const route = `${CHAT}/reminders/${line.uuid}`;
  const press = (action: string, rev: number, until?: string) => asUser(d.url, "POST", `${route}/${action}`, { rev, until });
  const rows = async () => (await asUser(d.url, "GET", CHAT)).data.entries.filter((e: any) => e.text === words);
  const current = async () => (await rows())[0].reminder;
  expect((await asUser(d.url, "GET", "/api/chat-page")).data.chats.find((c: any) => c.bot === defaultId).last.text).toBe("Check Statement Then see https://example.com/orders");
  expect((await asUser(d.url, "POST", route + "/done", { rev: 0 }, { headers: { "x-ckanban-quick-chat": `one/home${defaultId}` } })).status).toBe(403);
  expect((await press("done", 0)).data).toEqual({ rev: 1, state: "done" });
  await restart(() => {});
  expect(await current()).toEqual({ rev: 1, state: "done" });
  expect((await press("undo", 1)).data.state).toBe("open");
  const later = soon(3600_000);
  const pair = await Promise.all([press("later", 2, later), press("later", 2, later)]);
  expect(pair.map((x) => x.status).sort()).toEqual([200, 409]);
  const waiting = await current();
  expect(waiting).toMatchObject({ rev: 3, state: "waiting", until: later });
  expect((await press("undo", 3)).data.state).toBe("open");
  expect((await get(waiting.job)).state).toBe("cancelled");
  expect((await press("later", 2, later)).status).toBe(409);
  const other = (await press("later", 3, later)).data;
  expect((await d.api("POST", `${HOME}/${other.job}/cancel`, {})).status).toBe(200);
  expect(await current()).toEqual({ rev: 4, state: "open" });

  // A stop after the pointer was written but before the job. The original revision can still retry.
  await restart(() => {
    const f = join(d.home, "chat-page/one", defaultId, "reminders", line.uuid + ".json");
    writeFileSync(f, JSON.stringify({ text: words, rev: 5, job: "cut00002" }));
  });
  expect(await current()).toEqual({ rev: 4, state: "open" });
  const at = soon(3500);
  const repeated = (await press("later", 4, at)).data;
  expect(repeated).toMatchObject({ rev: 5, state: "waiting", until: at });
  expect(JSON.parse(readFileSync(jobFile(repeated.job), "utf8"))).toMatchObject({ state: "scheduled", at, action: { kind: "reminder", text: words }, chat: { bot: defaultId } });
  await restart(() => {});
  expect((await press("later", 4, at)).status).toBe(409);
  await over(repeated.job);
  await until(() => sent("Check Statement").length >= 2, 10_000, "original and repeat alerts");
  expect(sent("Check Statement").map((a) => a.label)).toEqual(Array(2).fill("Check Statement\nThen see https://example.com/orders"));
  expect((await rows()).map((e: any) => e.reminder)).toEqual([{ state: "returned", rev: 5 }, { state: "open", rev: 0 }]);
  expect((await lines("Check [Statement]")).map((l) => l.key)).toEqual([`reminder:${first.id}`, `reminder:${repeated.job}`]);
  expect((await press("undo", 5)).status).toBe(409);
}, 60_000);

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

const record = (uuid: string) => join(d.home, "chat-page/one", defaultId, "reminders", uuid + ".json");
const pressLine = (uuid: string, action: string, rev = 0) =>
  asUser(d.url, "POST", `${CHAT}/reminders/${uuid}/${action}`, { rev, until: soon(3000) });

for (const damage of ["empty", "missing", "job"]) {
  test(`damaged reminder: ${damage} leaves the words in the chat`, async () => {
    const id = "bad" + damage;
    await restart(() => saved(id, id, {}));
    await over(id);
    const [{ uuid }] = await lines(id);
    const file = damage === "job" ? jobFile((await pressLine(uuid, "later")).data.job) : record(uuid);
    const original = readFileSync(file);
    try {
      if (damage === "missing") rmSync(file);
      else writeFileSync(file, "");
      const status = damage === "missing" ? 404 : 500;
      expect((await asUser(d.url, "GET", `${CHAT}/reminders/${uuid}`)).status).toBe(status);
      expect((await pressLine(uuid, "done")).status).toBe(status);
      const page = await asUser(d.url, "GET", CHAT);
      expect(page.status).toBe(200);
      const entry = page.data.entries.find((e: any) => e.uuid === uuid);
      expect(entry.text).toBe(id);
      expect(entry.reminder).toBeUndefined();
    } finally {
      writeFileSync(file, original);
    }
  }, 30_000);
}

test("late delivery note stays on that line and alert only", async () => {
  const text = "Collect the parcel";
  await restart(() => saved("late0002", text, { at: soon(-300_000) }));
  await over("late0002");
  const [first] = await lines(text);
  expect(first.text).toContain("(was due ");
  await until(() => sent(text).length, 10_000, "late alert");
  expect(sent(text)[0].label).toBe(first.text);
  const repeat = (await pressLine(first.uuid, "later")).data.job;
  const job = await over(repeat);
  await until(() => sent(text).length === 2, 10_000, "on-time alert");
  expect([JSON.parse(readFileSync(record(first.uuid), "utf8")).text, job.action.text, job.name,
    (await lines(text))[1].text, sent(text)[1].label]).toEqual(Array(5).fill(text));
}, 30_000);

test("held reminders respect Done, Undo and Later at send time, and still send old and unreadable ones", async () => {
  const clock = (offset: number) => new Date(Date.now() + offset * 3600_000).toTimeString().slice(0, 5);
  const held = join(d.home, "held-reminders.json");
  const ids = ["night001", "night002", "night003", "night004"];
  const notify = join(d.home, "notify.json");
  const settings = readFileSync(notify, "utf8");
  await restart(() => {
    writeFileSync(notify, JSON.stringify({ ...JSON.parse(settings), helper: true }));
    writeFileSync(join(d.home, "helper.json"), JSON.stringify({ night: { start: clock(-1), end: clock(1) }, nightOptIn: false }));
    for (const id of ids) saved(id, id, {});
  });
  await Promise.all(ids.map(id => over(id)));
  const [done, undo, later, broken] = await Promise.all(ids.map(async id => (await lines(id))[0].uuid));
  expect((await pressLine(done, "done")).status).toBe(200);
  expect((await pressLine(undo, "done")).status).toBe(200);
  expect((await pressLine(undo, "undo", 1)).status).toBe(200);
  const repeat = (await pressLine(later, "later")).data.job;
  await over(repeat);
  const list = () => JSON.parse(readFileSync(held, "utf8"));
  await until(() => existsSync(held) && list().length === 5, 10_000, "all five held");
  await restart(() => {
    rmSync(record(broken));
    writeFileSync(held, JSON.stringify([...list(), { board: "one", bot: defaultId, job: "old00001", text: "night old" }]));
  });
  expect((await asUser(d.url, "POST", "/api/helper/settings", { nightOptIn: true })).status).toBe(200);
  await until(() => sent("night old").length, 10_000, "last held alert");
  await restart(() => writeFileSync(notify, settings));
  expect(sent("night").map(a => a.label).sort()).toEqual(["night old", ...ids.slice(1)]);
  expect(JSON.parse(readFileSync(record(later), "utf8"))).toMatchObject({ deliveredBy: ids[2], job: repeat });
}, 40_000);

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
