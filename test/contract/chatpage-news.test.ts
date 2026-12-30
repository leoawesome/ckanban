/** The Chat page tells what happens in the tickets a chat handed out, once each, and passes on the user's own answers (contracts/api.md, "Chat page"). */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon, until } from "./daemon";
import { readJsonl } from "./files";
import { chatPageOff, defaultId, fixtureBot, startRoomDaemon } from "./huddle-bots";
import { Scripts, type Step, scriptDir, settled, view } from "./runs";
import { asUser } from "./user-browser";

const chat = `/api/chat-page/chats/${defaultId}`;
const at = "2026-12-01T08:00:00.000Z";
const SAME = "t_20261201_same";
const MAIN = "t_20261201_main";
const TASK = "t_20261201_task";
const SHOP = "t_20261201_shop";
const POND = "t_20261201_pond";
const POND_TASK = "t_20261201_pump";
const form = (question: string): Step => ({ status: "questions", summary: "Asked.", text: "One question.", tools: [{ id: `tu_${question.replaceAll(/\W/g, "")}`, name: "mcp__ckanban__ask_questions", input: { questions: [{ question, options: [{ label: "Red" }, { label: "Blue" }] }] } }] });
const done: Step = { status: "done", summary: "Read it.", text: "Read it.", tryIt: "Open the page" };
type Call = { method: string; path: string; body?: unknown };

let d: Daemon;
let s: Scripts;
let root: string;
let plan: string;
let out: string;
const file = (n: string) => join(d.home, "chat-page", n);
const T = (board: string) => `/api/profiles/${board}/tickets`;
const seed = (home: string, board: string, id: string, title: string, script: string, more = "", status = "planning") => {
  const dir = join(home, "profiles", board, "tickets", id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "ticket.md"), `---\nid: ${id}\ntitle: ${title}\ncreatedAt: ${at}\nupdatedAt: ${at}\norder: 1\nmode: auto\nstatus: ${status}\n${more}---\n[fake:${script}]\n`);
};

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "ck-contract-news-"));
  s = new Scripts(scriptDir(root));
  plan = join(root, "plan.json");
  out = join(root, "out.jsonl");
  d = await startRoomDaemon({
    env: { FAKE_SCRIPT_DIR: s.dir, FAKE_TRANSCRIPT: "1", FAKE_PLAN_FILE: plan, FAKE_CALL_OUT: out, CKANBAN_TICK_MS: "200", CKANBAN_CHAT_WAKE_MS: "3600000" },
    before({ home, project }) {
      chatPageOff(home);
      for (const [i, slug] of ["one", "two"].entries()) {
        const path = join(project, slug);
        mkdirSync(path, { recursive: true });
        mkdirSync(join(home, "profiles", slug), { recursive: true });
        writeFileSync(join(home, "profiles", slug, "profile.json"), JSON.stringify({ name: slug.toUpperCase(), slug, path, workspace: "folder", createdAt: `2026-09-0${i + 1}T08:00:00.000Z` }));
        seed(home, slug, SAME, `Same on ${slug}`, `same-${slug}`);
      }
      seed(home, "one", MAIN, "Garden feature", "garden", "main: true\n", "review");
      seed(home, "one", TASK, "Dig the beds", "dig", `tool: true\nkind: build\npartOf: ${MAIN}\n`);
      seed(home, "one", SHOP, "Shop feature", "shop", 'main: true\nplan: {"state":"paused"}\n', "backlog");
    },
  });
}, 60_000);
afterAll(async () => {
  await d?.stop();
  rmSync(root, { recursive: true, force: true });
}, 30_000);

/** The user's message; the stand-in teammate makes `calls` in its reply. Resolves with their answers. */
async function say(text: string, calls: (Call & { waitFile?: string })[] = []): Promise<{ status: number; data: any }[]> {
  const before = readJsonl(out).length;
  writeFileSync(plan, JSON.stringify([{ match: text, calls }]));
  const r = await asUser(d.url, "POST", `${chat}/messages`, { text, typed: true });
  expect(r.status, r.text).toBe(202);
  await until(async () => {
    const v = (await asUser(d.url, "GET", chat)).data;
    const e = v.entries.filter((x: any) => x.kind !== "news" && x.kind !== "reminder");
    return !v.chat.running && e.at(-1)?.kind === "reply" && e.at(-2)?.text === text && readJsonl(out).length === before + calls.length;
  }, 45_000, `the reply to ${text}`);
  return readJsonl(out).slice(before).map((x: any) => ({ status: x.status, data: JSON.parse(x.text) }));
}
const make = (board: string, title: string, steps: Step[]): Call => ({ method: "POST", path: T(board), body: { title, body: s.set(title.toLowerCase().replaceAll(" ", "-"), steps), status: "ready", mode: "auto" } });
const answer = (board: string, ticketId: string, extra = {}): Call => ({ method: "POST", path: `${chat}/answer`, body: { board, ticketId, ...extra } });
const lines = (): any[] => {
  const dir = file(`one/${defaultId}`);
  return existsSync(dir) ? readdirSync(dir).sort().flatMap((f) => readJsonl(join(dir, f))) : [];
};
const news = (id?: string, board?: string) => lines().filter((l) => l.what !== "handed" && (!id || l.ticketId === id) && (!board || l.board === board)).map((l) => [l.what, l.text]);
const told = (n: number, id?: string, board?: string) => until(() => news(id, board).length >= n, 20_000, `${n} lines of ${id ?? "all"}`);
/** Longer than a state must hold (5 s) and the tick (1 s). */
const quiet = () => Bun.sleep(7_500);
/** The first message of each run a ticket's script had. */
const heard = (script: string) => s.runs(script).map((r) => r.prompt ?? "");

test("off: nothing is written; switched on, the past stays untold", async () => {
  const r = await d.api("POST", T("one"), { title: "Old work", body: s.set("old", [done]), status: "ready", mode: "auto" });
  await settled(d, "one", r.data.id, (t) => t.status === "review");
  expect(readdirSync(file(""))).toEqual(["settings.json"]);
  expect((await d.api("PATCH", "/api/chat-page", { on: true, home: "one" })).status).toBe(200);
}, 60_000);

const ids: Record<string, string> = {};
test("each of the four lines once, within 10 seconds, also straight to Done", async () => {
  const made = await say("Please start the four jobs", [
    make("one", "Cakes", [form("Which colour?"), done, done]),
    make("two", "Roses", [done, done]),
    make("one", "Oven", [{ status: "blocked", summary: "No key.", text: "The oven key is missing." }]),
    make("two", "Ribbons", [{ ...done, calls: [{ method: "PATCH", path: `${T("two")}/{ticket}`, body: { status: "done" } }] }]),
  ]);
  expect(made.map((m) => m.status)).toEqual([201, 201, 201, 201]);
  for (const m of made) ids[m.data.title] = m.data.id;
  await told(4);
  await quiet();
  expect(news(ids.Cakes)).toEqual([["asks", "Which colour?"]]);
  expect(news(ids.Roses)).toEqual([["ready", "Try this: Open the page"]]);
  expect(news(ids.Oven)).toEqual([["stuck", expect.stringContaining("The oven key is missing.")]]);
  expect(news(ids.Ribbons)).toEqual([["done", ""]]);
  expect(news()).toHaveLength(4);
  for (const l of lines().filter((l) => l.what !== "handed")) {
    const t = await view(d, l.board, l.ticketId);
    expect(l.ms - Date.parse(t.runEndedAt)).toBeLessThan(10_000);
  }
  // The reply names each ticket once.
  const { entries } = (await asUser(d.url, "GET", chat)).data;
  expect(entries.find((e: any) => e.kind === "reply").tickets.map((t: any) => t.title).sort()).toEqual(["Cakes", "Oven", "Ribbons", "Roses"]);
}, 90_000);

test("the teammate hears of it with the next message, and an answer is the user's words whatever the AI sends", async () => {
  const text = "Blue, with a little gold";
  const before = heard("cakes").length;
  const r = await say(text, [
    answer("one", ids.Cakes, { text: "Red", message: "Red", answer: "Red" }),
    answer("one", ids.Cakes),
    answer("two", ids.Roses),
    answer("one", "t_20261201_none"),
    answer("nowhere", ids.Cakes),
    { method: "POST", path: `${chat}/answer`, body: {} },
  ]);
  expect(r.map((x) => x.status)).toEqual([200, 409, 409, 404, 404, 400]);
  expect(r[0].data).toEqual({ ok: true, board: "one", ticketId: ids.Cakes, title: "Cakes", text });
  expect(r[1].data.error).toContain("already passed on");
  expect(r[2].data.error).toBe("That ticket asks the user nothing now.");
  const t = await settled(d, "one", ids.Cakes, (t) => (t.session?.openQuestions ?? 0) === 0 && heard("cakes").length > before);
  expect(t.startedBy ?? null).toBe(null);
  const prompt = heard("cakes")[before];
  expect(prompt.startsWith(text)).toBe(true);
  expect(prompt).not.toContain("Message from");
  expect(prompt).not.toContain("Red");
  const talk = (await d.api("GET", `${T("one")}/${ids.Cakes}/conversation`)).data.entries;
  const mine = talk.filter((e: any) => e.role === "user" && e.text?.includes(text));
  expect(mine).toHaveLength(1);
  expect(mine[0].peer ?? null).toBe(null);
  const log = readFileSync(join(d.home, "profiles/one/tickets", ids.Cakes, "activity.jsonl"), "utf8").split("\n").filter((l) => l.includes(text) && l.includes('"by"'));
  expect(log.length).toBeGreaterThan(0);
  for (const l of log) expect(JSON.parse(l).by).toBe("user");
  // What the chat's own AI was told, quoted and as information.
  const told = readJsonl(d.env.FAKE_ARGS_FILE).filter((x: any) => x.prompt?.startsWith(text) && x.prompt.includes("News from the board"));
  expect(told).toHaveLength(1);
  expect((told[0] as any).prompt).toContain(`"Cakes" (${ids.Cakes}, board one) asks the user: "Which colour?"`);
}, 90_000);

test("with every alert off; the same ticket id on two boards; a main ticket speaks for its task", async () => {
  const kinds = Object.fromEntries(["stalled", "questions", "proposal", "review", "failed", "limit", "blocked", "huddle", "reply", "message"].map((k) => [k, false]));
  const off = await asUser(d.url, "POST", "/api/notify", { kinds });
  expect(off.status, off.text).toBe(200);
  s.set("same-one", [form("Which day?"), done]);
  s.set("same-two", [form("Which street?"), form("Which house?"), done]);
  s.set("dig", [form("How deep?"), done]);
  const r = await say("Start the same ones and the digging", [
    { method: "PATCH", path: `${T("one")}/${SAME}`, body: { status: "ready" } },
    { method: "PATCH", path: `${T("two")}/${SAME}`, body: { status: "ready" } },
    { method: "POST", path: `${T("one")}/${TASK}/chat`, body: { text: "Go ahead [fake:dig]" } },
  ]);
  expect(r.map((x) => x.status), JSON.stringify(r[2].data).slice(0, 400)).toEqual([200, 200, 202]);
  await told(1, SAME, "one");
  await told(1, SAME, "two");
  await told(1, MAIN);
  await quiet();
  expect(news(SAME, "one")).toEqual([["asks", "Which day?"]]);
  expect(news(SAME, "two")).toEqual([["asks", "Which street?"]]);
  expect(news(MAIN)).toEqual([["asks", "Build: Dig the beds asks a question"]]);
  expect(news(TASK)).toEqual([]);
  expect(lines().filter((l) => l.what === "handed" && [MAIN, TASK].includes(l.ticketId)).map((l) => l.ticketId)).toEqual([MAIN]);
}, 90_000);

test("one message answers two tickets, each on its own board", async () => {
  const r = await say("Tuesday, in the long street", [answer("one", SAME), answer("two", SAME)]);
  expect(r.map((x) => [x.status, x.data.board])).toEqual([[200, "one"], [200, "two"]]);
  for (const b of ["one", "two"]) {
    await settled(d, b, SAME, (t) => (t.session?.openQuestions ?? 0) === (b === "one" ? 0 : 1) && heard(`same-${b}`).length === 2);
    expect(heard(`same-${b}`)[1].startsWith("Tuesday, in the long street")).toBe(true);
  }
  // A second question is told again.
  await told(2, SAME, "two");
  expect(news(SAME, "two")).toEqual([["asks", "Which street?"], ["asks", "Which house?"]]);
}, 90_000);

/** A quiet Backlog ticket whose run asks `question`. */
const parked = async (board: string, title: string, question: string): Promise<string> => {
  const r = await d.api("POST", T(board), { title, body: s.set(title.toLowerCase().replaceAll(" ", "-"), [form(question), done]), status: "backlog", mode: "auto" });
  expect(r.status, r.text).toBe(201);
  return r.data.id;
};
const history = (board: string, id: string): string[] => readJsonl(join(d.home, `profiles/${board}/tickets`, id, "comments.jsonl")).map((c: any) => c.text).filter((t: string) => t.startsWith("Message sent"));
const inList = async (id: string) => (await asUser(d.url, "GET", `/api/chat-page/tickets?since=${encodeURIComponent(at)}`)).data.tickets.find((t: any) => t.id === id);

test("a Backlog ticket the chat writes to is shaped now, so its question is heard; the message names the teammate", async () => {
  const id = await parked("two", "Paper bags", "Which bag?");
  expect(await inList(id)).toBeUndefined();
  const [r] = await say("Get the paper bags going", [{ method: "POST", path: `${T("two")}/${id}/chat`, body: { text: "Please start on the bags" } }]);
  expect(r.status, JSON.stringify(r.data).slice(0, 400)).toBe(202);
  await settled(d, "two", id, (t) => t.session?.openQuestions === 1);
  const t = await view(d, "two", id);
  expect(t.status).toBe("planning");
  expect(t.attention?.kind).toBe("questions");
  expect(await inList(id)).toMatchObject({ state: "asks", ask: "Which bag?", status: "planning" });
  await told(1, id);
  await quiet();
  expect(news(id)).toEqual([["asks", "Which bag?"]]);
  const prompt = heard("paper-bags")[0];
  expect(prompt.slice(0, 200)).toStartWith("Message from @pip on the Chat page: Please start on the bags");
  expect(prompt).not.toContain(`home${defaultId}`);
  expect(history("two", id)).toEqual(["Message sent by @pip on the Chat page."]);

  // Still a teammate's message: a second one leaves the user's question open.
  const [again] = await say("Tell the bags they are for bread", [{ method: "POST", path: `${T("two")}/${id}/chat`, body: { text: "They are for bread" } }]);
  expect(again.status).toBe(202);
  await until(() => heard("paper-bags").length === 2, 20_000, "its second run");
  await settled(d, "two", id);
  expect((await view(d, "two", id)).closedForms ?? {}).toEqual({});
  const log = readFileSync(join(d.home, "profiles/two/tickets", id, "activity.jsonl"), "utf8").split("\n").filter((l) => l.includes("They are for bread") && l.includes('"by"'));
  expect(log.length).toBeGreaterThan(0);
  for (const l of log) expect(JSON.parse(l).by).toBe("ai");
}, 90_000);

test("a parked feature whose work had started isn't put back in Planning", async () => {
  s.set("shop", [done]);
  expect((await view(d, "one", SHOP)).plan?.state).toBe("paused");
  const [r] = await say("Ask the shop feature how far it is", [{ method: "POST", path: `${T("one")}/${SHOP}/chat`, body: { text: "How far are you?" } }]);
  expect(r.status).toBe(202);
  await settled(d, "one", SHOP);
  expect((await view(d, "one", SHOP)).status).not.toBe("planning");
}, 60_000);

test("a task of a feature that hasn't started stays in Backlog, where its feature starts it from", async () => {
  // Added now: a feature that is there when the server starts has its plan running already.
  s.set("pump", [done]);
  s.set("pond", [done]);
  seed(d.home, "one", POND, "Pond feature", "pond", "main: true\n");
  seed(d.home, "one", POND_TASK, "Pick a pump", "pump", `tool: true\nkind: build\nparentId: ${POND}\n`, "backlog");
  await until(async () => (await d.api("GET", `${T("one")}/${POND_TASK}`)).status === 200, 15_000, "the new tickets");
  await say("Tell the pump task to take the small one", [{ method: "POST", path: `${T("one")}/${POND_TASK}/chat`, body: { text: "Take the small one" } }]);
  expect((await view(d, "one", POND_TASK)).status).toBe("backlog");
  // The user's own message leaves it there too: a feature takes its tasks from Backlog only. Work to build
  // isn't answered before its feature starts: the message waits in the task.
  await asUser(d.url, "POST", `${T("one")}/${POND_TASK}/chat`, { text: "The small one, please" });
  expect((await view(d, "one", POND_TASK)).status).toBe("backlog");
  expect((await asUser(d.url, "POST", `${T("one")}/${POND}/plan`, { action: "start" })).status).toBe(200);
  await until(async () => (await view(d, "one", POND_TASK)).status === "ready", 15_000, "the feature takes up its task");
}, 60_000);

test("a message to the ticket in the same reply doesn't make it this chat's for an answer that doesn't name it", async () => {
  const works = s.gate("window");
  const id = (await d.api("POST", T("two"), { title: "Window sign", body: s.set("window", [form("Which font?"), form("Which font, then?"), { ...done, waitFile: works.file }, done, done]), status: "ready", mode: "auto" })).data.id;
  await settled(d, "two", id, (t) => t.session?.openQuestions === 1);
  const write: Call = { method: "POST", path: `${T("two")}/${id}/chat`, body: { text: "The user is about to answer" } };
  const r = await say("The round one", [write, answer("two", id)]);
  expect(r.map((x) => x.status)).toEqual([202, 409]);
  expect(r[1].data.error).toContain("this chat didn't start that ticket");
  // It is this chat's from the next message on, also when the teammate writes to it again first.
  await settled(d, "two", id, (t) => !t.running && t.session?.openQuestions === 1);
  // (The run its message starts goes on working, so the question is still there.)
  const again = await say("The square one", [write, answer("two", id)]);
  works.release();
  expect(again.map((x) => x.status)).toEqual([202, 200]);
}, 90_000);

test("a hidden teammate's ticket asks in the main teammate's chat, and in its own again once it is shown", async () => {
  const moss = fixtureBot(d, "moss", { provider: "claude" });
  const hide = (hidden: string[]) => {
    const f = join(d.home, "bots-v1/active/index.json");
    const list = JSON.parse(readFileSync(f, "utf8"));
    writeFileSync(`${f}.new`, JSON.stringify({ ...list, revision: list.revision + 1, routing: { core: defaultId, boards: {}, hidden } }));
    renameSync(`${f}.new`, f);
  };
  const gate = s.gate("moss");
  const text = "Moss, start the fern job";
  s.set("ferns", [{ ...form("Which pot?"), waitFile: gate.file }, form("Which shelf?"), done]);
  writeFileSync(plan, JSON.stringify([{ match: text, calls: [{ method: "POST", path: T("one"), body: { title: "Ferns", body: "[fake:ferns]", status: "ready", mode: "auto", teammate: moss } }] }]));
  expect((await asUser(d.url, "POST", `/api/chat-page/chats/${moss}/messages`, { text, typed: true })).status).toBe(202);
  const at = (bot: string) => { const dir = file(`one/${bot}`); return existsSync(dir) ? readdirSync(dir).sort().flatMap((f) => readJsonl(join(dir, f))).filter((l: any) => l.title === "Ferns") : []; };
  const id = await until(() => at(moss)[0]?.ticketId, 30_000, "the fern ticket");
  try {
    hide([moss]);
    gate.release();
    await until(() => at(defaultId).length, 25_000, "the question in the main teammate's chat");
    await quiet();
    expect(at(defaultId).map((l: any) => [l.what, l.text])).toEqual([["asks", "Which pot?"]]);
    expect(at(moss).map((l: any) => l.what)).toEqual(["handed"]);
    // Only the news moved: the ticket is still its own, so the next question comes there once it is back.
    hide([]);
    await asUser(d.url, "POST", `${T("one")}/${id}/chat`, { text: "The blue pot", typed: true });
    await until(() => at(moss).some((l: any) => l.text === "Which shelf?"), 25_000, "the next question in its own chat");
    // The first one stood with the main teammate: at most a quiet line there says where it went.
    expect(at(defaultId).filter((l: any) => l.what !== "asking")).toHaveLength(1);
  } finally { gate.release(); hide([]); }
}, 120_000);

test("a floating chat's message moves nothing and keeps its words, also from the same teammate", async () => {
  const id = await parked("two", "Gift tags", "Which tag?");
  const before = readJsonl(out).length;
  const text = "Get the gift tags going";
  writeFileSync(plan, JSON.stringify([{ match: text, calls: [{ method: "POST", path: `${T("two")}/${id}/chat`, body: { text: "Please start on the tags" } }] }]));
  const c = await asUser(d.url, "POST", "/api/profiles/one/chats", { text, ai: `teammate:${defaultId}` });
  expect(c.status, c.text).toBe(201);
  await until(() => readJsonl(out).length > before, 20_000, "the floating chat's call");
  expect((readJsonl(out)[before] as any).status).toBe(202);
  await settled(d, "two", id, (t) => t.session?.openQuestions === 1);
  expect(heard("gift-tags")[0].slice(0, 200)).toStartWith(`Message from the quick chat ${c.data.id} on ONE: Please start on the tags`);
  expect(history("two", id)).toEqual([`Message sent by the quick chat ${c.data.id} on ONE.`]);
  expect((await view(d, "two", id)).status).toBe("backlog");
  await quiet();
  expect(news(id)).toEqual([]);
}, 60_000);

test("refused: a ticket of nobody's chat unless the message names it, and a question asked after the message", async () => {
  const other = (await d.api("POST", T("two"), { title: "Paper lanterns", body: s.set("lanterns", [form("How many?"), { ...done, waitFile: s.gate("lanterns").file }, done]), status: "ready", mode: "auto" })).data.id;
  await settled(d, "two", other, (t) => t.session?.openQuestions === 1);
  const no = await say("Twelve of them", [answer("two", other)]);
  expect(no[0].status).toBe(409);
  expect(no[0].data.error).toContain("this chat didn't start that ticket");
  expect((await view(d, "two", other)).session.openQuestions).toBe(1);

  // The ticket asks after the user wrote: the message, which waited in line behind another reply, can't have been meant for it.
  const late = s.gate("late");
  const reply = s.gate("reply");
  s.set("late", [{ ...form("Which size?"), waitFile: late.file }, done]);
  const start = "Start the late one";
  const waits = "Take the small one";
  writeFileSync(plan, JSON.stringify([
    { match: start, calls: [{ method: "POST", path: T("one"), body: { title: "Late one", body: "[fake:late]", status: "ready", mode: "auto" } }, { method: "GET", path: "/api/chat-page", waitFile: reply.file }] },
  ]));
  const from = readJsonl(out).length;
  expect((await asUser(d.url, "POST", `${chat}/messages`, { text: start })).status).toBe(202);
  const id = await until(() => lines().find((l) => l.title === "Late one")?.ticketId, 20_000, "the late ticket");
  expect((await asUser(d.url, "POST", `${chat}/messages`, { text: waits })).data.waiting).toBe(1);
  writeFileSync(plan, JSON.stringify([{ match: waits, calls: [answer("one", id)] }]));
  late.release();
  await settled(d, "one", id, (t) => t.session?.openQuestions === 1);
  reply.release();
  const all = await until(() => { const l = readJsonl(out).slice(from); return l.length === 3 ? l : null; }, 30_000, "the answer that comes too late") as any[];
  expect(all[2]).toMatchObject({ method: "POST", status: 409 });
  expect(all[2].text).toContain("after the user wrote this message");
  expect((await view(d, "one", id)).session.openQuestions).toBe(1);
  await told(1, id);

  // A follow-up has the ticket working while its form is still open: the answer reaches that run and closes the form.
  const open = (await view(d, "two", other)).session.openFormId;
  expect((await d.api("POST", `${T("two")}/${other}/follow-up`, { after: "2h", note: "Look again" })).status).toBe(201);
  expect((await d.api("POST", `${T("two")}/${other}/follow-up/now`, {})).status).toBe(202);
  await until(async () => (await view(d, "two", other)).running && heard("lanterns").length === 2, 20_000, "its run");
  const yes = await say("For Paper lanterns: twelve", [answer("two", other)]);
  expect(yes[0]).toMatchObject({ status: 200, data: { ticketId: other, text: "For Paper lanterns: twelve" } });
  s.gate("lanterns").release();
  const closed = await until(async () => (await view(d, "two", other)).closedForms?.[open], 20_000, "the form to close");
  expect(closed.by).toBe("chat");
  expect((await settled(d, "two", other)).attention?.kind).not.toBe("questions");
  ids.late = id;
}, 120_000);

test("a row carries what the ticket asks, to answer it in place; an older question can't be answered any more", async () => {
  const two = { ...form("Which cover?") } as any;
  two.tools[0].input.questions.push({ question: "Which boxes?", options: [{ label: "Small" }, { label: "Large" }], multiSelect: true });
  const [made] = await say("Start the covers", [make("one", "Covers", [two, { ...form("Which day?"), waitFile: s.gate("covers").file }, done])]);
  const id = made.data.id;
  await settled(d, "one", id, (t) => t.session?.openQuestions === 2);
  const list = async () => (await asUser(d.url, "GET", `/api/chat-page/tickets?since=${encodeURIComponent(at)}`)).data.tickets.find((t: any) => t.id === id);
  const first = (await until(async () => { const t = await list(); return t?.answer ? t : null; }, 10_000, "the open question")).answer;
  const open = (await view(d, "one", id)).session.openFormId;
  expect(first).toMatchObject({ ticketId: id, id: open, form: { key: open, questions: [{ question: "Which cover?", options: [{ label: "Red" }, { label: "Blue" }] }, { question: "Which boxes?", multiSelect: true }] } });
  // The chat's own rows have the same.
  await until(async () => (await asUser(d.url, "GET", chat)).data.tickets[`one/${id}`]?.answer?.id === open, 10_000, "the chat's row");

  const send = (text: string, answers: string, requestId = crypto.randomUUID()) => asUser(d.url, "POST", `${T("one")}/${id}/chat`, { text, answers, requestId }, { headers: { "x-ckanban-source": "ui" } });
  const words = "My answers:\n- Which cover? → Blue\n- Which boxes? → Small; Large";
  expect((await send(words, "another")).status).toBe(409);
  expect((await view(d, "one", id)).session.openQuestions).toBe(2);
  const same = crypto.randomUUID();
  expect((await send(words, open, same)).status).toBe(202);
  // The same press again is the same message, also when its question is gone by now.
  const again = await send(words, open, same);
  expect([again.status, typeof again.data.sentBefore]).toEqual([202, "string"]);
  await until(async () => (await list())?.state === "working", 10_000, "the ticket to go on");
  expect((await list()).answer).toBeNull();
  const late = await send(words, open);
  expect([late.status, late.data.error]).toEqual([409, "This question was answered or has changed. Your answer was not sent."]);
  s.gate("covers").release();
  await settled(d, "one", id, (t) => t.session?.openQuestions === 1);
  await until(async () => (await list())?.answer?.form?.questions[0].question === "Which day?", 10_000, "the next question");
  expect((await send(words, open)).status).toBe(409);
  expect(s.runs("covers").filter((r) => (r.prompt ?? "").includes("Small; Large"))).toHaveLength(1);
  expect((await send("My answers:\n- Which day? → Red", (await list()).answer.id)).status).toBe(202);
  await settled(d, "one", id, (t) => t.status === "review");
  await quiet();
}, 90_000);

test("a planned ticket's row has the quick buttons of its chat; Start work starts it once, an older tap does nothing", async () => {
  const id = "t_20261201_plan";
  s.set("plan", [
    { text: 'The plan is ready.\n<ckanban-replies>["Start work", "Change something first"]</ckanban-replies>' },
    { text: 'Changed.\n<ckanban-replies>["Start work", "Change something else"]</ckanban-replies>' },
    { ...done, waitFile: s.gate("plan").file },
  ]);
  seed(d.home, "one", id, "Plan the stall", "plan");
  await until(async () => (await d.api("GET", `${T("one")}/${id}`)).status === 200, 10_000, "the ticket");
  const ui = { headers: { "x-ckanban-source": "ui" } };
  const say = (text: string, answers?: string) => asUser(d.url, "POST", `${T("one")}/${id}/chat`, { text, typed: false, answers }, ui);
  const row = async () => (await asUser(d.url, "GET", `/api/chat-page/tickets?since=${encodeURIComponent(at)}`)).data.tickets.find((t: any) => t.id === id);
  const offered = (word: string) => until(async () => { const r = await row(); return r?.answer?.buttons?.some((b: any) => b.text === word) ? r.answer : null; }, 30_000, word);
  expect((await say("[fake:plan] Plan it")).status).toBe(202);
  const first = await offered("Change something first");
  expect(first).toEqual({ ticketId: id, id: expect.stringMatching(/^words:/), form: null, buttons: [{ do: "start" }, { do: "say", text: "Change something first" }] });
  expect((await say("Change something first", first.id)).status).toBe(202);
  const now = await offered("Change something else");
  const start = (answers: string) => asUser(d.url, "PATCH", `${T("one")}/${id}`, { status: "ready", sawStatus: "planning", answers }, ui);
  const runs = heard("plan").length;
  const late = await start(first.id);
  expect([late.status, late.data.error]).toEqual([409, "The ticket has moved on, so this tap did nothing."]);
  expect((await view(d, "one", id)).status).toBe("planning");
  expect((await start(now.id)).status).toBe(200);
  await until(async () => heard("plan").length === runs + 1 && (await row())?.state === "working", 20_000, "the work");
  // The same tap once more: it works already.
  expect((await start(now.id)).status).toBe(409);
  for (const path of ["done-check", "desk/try-now"]) expect((await asUser(d.url, "POST", `${T("one")}/${id}/${path}`, { action: "retry", answers: now.id }, ui)).data.error).toBe("The ticket has moved on, so this tap did nothing.");
  s.gate("plan").release();
  await settled(d, "one", id, (t) => t.status === "review");
  expect(heard("plan")).toHaveLength(runs + 1);
  await quiet();
}, 120_000);

test("a plan that waits, or a question in planning, is one new line; a plain statement is none", async () => {
  const PLAN = "The plan is ready. Start work when you want it built.";
  const planned = (title: string, steps: Step[]): Call => { const c = make("one", title, steps); return { ...c, body: { ...(c.body as object), status: "planning" } }; };
  const card = { id: "tu_card", name: "mcp__ckanban__propose_ticket", input: { title: "Market stall", description: "## Goal\nA stall with a green roof." }, result: "Shown." };
  const [stall, colour, shelf] = (await say("Plan the stall, the colour and the shelf", [
    planned("Stall", [form("Which street?"), { text: "I wrote it down.", tools: [card] }, { ...done, waitFile: s.gate("stall").file }]),
    planned("Colour", [{ text: "Both fit.\n\n**Which green shall I take?**" }]),
    planned("Shelf", [{ text: "It is on the top shelf." }]),
  ])).map((x) => x.data.id);
  await told(1, stall);
  await told(1, colour);
  const ui = { headers: { "x-ckanban-source": "ui" } };
  const row = async () => (await asUser(d.url, "GET", chat)).data.tickets[`one/${stall}`];
  const sent = await asUser(d.url, "POST", `${T("one")}/${stall}/chat`, { text: "My answers:\n- Which street? → Red", answers: (await row()).answer.id }, ui);
  expect(sent.status, sent.text).toBe(202);
  await told(2, stall);
  expect(lines().at(-1)).toMatchObject({ what: "asks", ticketId: stall, text: PLAN });
  expect(lines().at(-1).ms - Date.parse((await view(d, "one", stall)).runEndedAt ?? (await row()).at)).toBeLessThan(10_000);
  expect((await row()).answer.buttons[0]).toMatchObject({ do: "start" });

  // The teammate hears what waits, not that somebody asked "New reply".
  await say("How is the stall going?");
  const prompt = (readJsonl(d.env.FAKE_ARGS_FILE) as any[]).findLast((x) => x.prompt?.startsWith("How is the stall going?")).prompt as string;
  expect(prompt).toContain(`(${stall}, board one) has its plan ready, the user starts it with Start work`);
  expect(prompt).toContain(`(${colour}, board one) asks the user: "Which green shall I take?"`);

  d.kill();
  await d.exited();
  await d.respawn();
  await quiet();
  expect(news(stall)).toEqual([["asks", "Which street?"], ["asks", PLAN]]);
  expect(news(colour)).toEqual([["asks", "Which green shall I take?"]]);
  expect(news(shelf)).toEqual([]);

  const start = await asUser(d.url, "PATCH", `${T("one")}/${stall}`, { status: "ready", sawStatus: "planning", answers: (await row()).answer.id }, ui);
  expect(start.status, start.text).toBe(200);
  await until(async () => (await row()).state === "working", 20_000, "the work");
  await quiet();
  expect(news(stall)).toHaveLength(2);
  s.gate("stall").release();
  await told(3, stall);
  expect(news(stall).at(-1)).toEqual(["ready", "Try this: Open the page"]);
}, 120_000);

test("what the user does themselves is no news", async () => {
  await until(async () => (await view(d, "two", ids.Roses)).status === "review", 5_000, "Roses in Review");
  const before = news(ids.Roses);
  expect((await asUser(d.url, "PATCH", `${T("two")}/${ids.Roses}`, { status: "done" })).status).toBe(200);
  const [kites] = await say("Start the kites", [make("one", "Kites", [{ ...done, waitFile: s.gate("never").file }])]);
  await until(async () => (await view(d, "one", kites.data.id)).running, 20_000, "Kites to work");
  expect((await asUser(d.url, "POST", `${T("one")}/${kites.data.id}/stop`, {})).status).toBeLessThan(300);
  await settled(d, "one", kites.data.id, (t) => t.outcome === "stopped");
  await quiet();
  expect(news(ids.Roses)).toEqual(before);
  expect(news(kites.data.id)).toEqual([]);
}, 60_000);

test("a plain reply writes nothing: the ticket stays as it was", async () => {
  const before = news(ids.Oven);
  s.set("oven", [{ text: "It is on the top shelf.\n<ckanban-stay/>" }]);
  const runs = heard("oven").length;
  expect((await d.api("POST", `${T("one")}/${ids.Oven}/chat`, { text: "Where is it?" })).status).toBe(202);
  await until(() => heard("oven").length > runs, 20_000, "its reply");
  await settled(d, "one", ids.Oven);
  await quiet();
  expect(news(ids.Oven)).toEqual(before);
}, 60_000);

test("what happened while the board was down is told at its start, and nothing twice", async () => {
  await quiet();
  const before = news();
  const late = news(ids.late);
  d.kill();
  await d.exited();
  const md = join(d.home, "profiles/one/tickets", ids.late, "ticket.md");
  writeFileSync(md, readFileSync(md, "utf8").replace(/^status: .*$/m, `status: done\ndoneAt: ${new Date().toISOString()}`));
  await d.respawn();
  await told(late.length + 1, ids.late);
  await quiet();
  expect(news(ids.late)).toEqual([...late, ["done", ""]]);
  expect(news()).toHaveLength(before.length + 1);
}, 90_000);

test("off again nothing is told, also not later; a deleted home board takes its chats with it", async () => {
  await say("One more: candles", [make("one", "Candles", [{ ...form("Which scent?"), waitFile: s.gate("candles").file }])]);
  const id = lines().find((l) => l.title === "Candles").ticketId;
  await d.api("PATCH", "/api/chat-page", { on: false });
  const before = lines().length;
  s.gate("candles").release();
  await settled(d, "one", id, (t) => t.session?.openQuestions === 1);
  await quiet();
  expect(lines()).toHaveLength(before);
  await d.api("PATCH", "/api/chat-page", { on: true });
  await quiet();
  expect(lines()).toHaveLength(before);

  expect((await asUser(d.url, "POST", `${chat}/seen`, {})).status).toBe(200);
  expect(Object.keys(JSON.parse(readFileSync(file("handed.json"), "utf8")))).toEqual(["one"]);
  for (const t of (await d.api("GET", T("one"))).data) if (t.running) await d.api("POST", `${T("one")}/${t.id}/stop`, {});
  const gone = await asUser(d.url, "DELETE", "/api/profiles/one", {});
  expect(gone.status, gone.text).toBeLessThan(300);
  await until(() => !existsSync(file("one")), 10_000, "the folder to go");
  await until(() => !("one" in JSON.parse(readFileSync(file("handed.json"), "utf8"))), 5_000, "the record to go");
  expect(JSON.parse(readFileSync(file("seen.json"), "utf8")).one).toBeUndefined();
}, 90_000);
