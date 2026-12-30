/** A plain answer ("Gold") goes straight to a ticket the chat didn't start when the teammate's reply right before it asked about exactly that ticket (contracts/api.md, "Chat page"). */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { until } from "./daemon";
import { defaultId, fixtureBot } from "./huddle-bots";
import { type Kit, T, asks, blocked, done, form, quiet, seed, start } from "./others-chat";
import { type Step, settled, view } from "./runs";
import { asUser } from "./user-browser";

const REFUSED = "Nothing was passed on: this chat didn't start that ticket";
const chat = `/api/chat-page/chats/${defaultId}`;
const words: Step = { status: "questions", summary: "Asked.", text: "**Which ribbon do you want?**" };
const PLAIN = ["Garland", "Lantern order", "Table cards", "Flower arch", "Window sign", "Shop awning", "Market stall"];
const ids: Record<string, string> = {};
/** A main ticket, and its task that offers a message to send. */
const PARTY = "t_20261201_prty", LETTER = "t_20261201_lett";
let k: Kit, rex: string, worker: string, evil: string, linked: string;
/** Worked by a third teammate, in whose chat it asks: neither of the two chats that talk here has it as its own. */
const make = (board: string, title: string, steps: Step[], more: object = {}) => k.make(board, title, steps, { teammate: worker, ...more });

beforeAll(async () => {
  // No wakes: a ticket that finishes would have the teammate speak between two messages.
  k = await start("straight", (home, s) => {
    seed(home, "two", PARTY, "Party", "main: true\n", "The party");
    const offer: Step = { status: "questions", summary: "Asked.", text: "**Shall I send the letter to Mei?**", calls: [{ method: "POST", path: `${T("two")}/{ticket}/send-cards`, body: { to: "Mei Ling", where: "WhatsApp", text: "Saturday at 10." } }] };
    seed(home, "two", LETTER, "Letter to Mei", `tool: true\nkind: build\nparentId: ${PARTY}\npartOf: ${PARTY}\nstatus: backlog\n`, s.set("letter", [offer, done]));
  }, { CKANBAN_CHAT_WAKE_MS: "3600000" });
  rex = fixtureBot(k.d, "rex", { provider: "claude" });
  worker = fixtureBot(k.d, "ada", { provider: "claude" });
  for (const t of PLAIN) ids[t] = await make("two", t, [form(`Which colour for ${t}?`), done]);
  ids["Gift ribbon"] = await make("two", "Gift ribbon", [words, done]);
  // Its question changes: the user answers it in the ticket, and it asks another one.
  ids["Cake box"] = await make("two", "Cake box", [form("Which size?"), form("Which lid?"), done]);
  // It shows a card to delete a ticket beside its question.
  ids["Old photos"] = await make("two", "Old photos", [{ ...form("Delete them?"), tools: [{ name: "mcp__ckanban__propose_delete", input: { ids: [ids.Garland], reason: "Old" } }, ...form("Delete them?").tools!] }, done]);
  // Its question holds another ticket's title and id.
  ids["Paper order"] = await make("two", "Paper order", [form(`Which paper for Flower arch (${ids["Flower arch"]})?`)]);
  // Titles that hold another ticket's title and id, or a link to it.
  evil = await make("two", `Card for Garland (${ids.Garland})`, [form("Which card?")], { body: k.s.set("evil", [form("Which card?")]) });
  linked = await make("two", `See #/two/${ids["Table cards"]}`, [form("Which link?")], { body: k.s.set("linked", [form("Which link?")]) });
  const all = [...Object.values(ids), evil, linked];
  // Every one asks, and its line is written: nothing new comes between a reply and the answer.
  await Promise.all(all.map((id) => k.told(1, id, worker)));
}, 90_000);
afterAll(() => k?.stop(), 30_000);

const answer = (id: string, bot = defaultId) => ({ method: "POST", path: `/api/chat-page/chats/${bot}/answer`, body: { board: "two", ticketId: id } });
const name = (t: string) => `${t} (${ids[t]})`;
const ask = (reply: string, bot = defaultId) => k.say(`What needs me ${Math.random()}?`, [], bot, reply);
const open = async (id: string) => (await view(k.d, "two", id)).session.openQuestions as number;
const refused = async (id: string, text = "Gold", bot = defaultId) => {
  const [r] = await k.say(text, [answer(id, bot)], bot);
  expect([r!.status, r!.data.error]).toEqual([409, expect.stringContaining(REFUSED)]);
};

test("refused when the reply names two tickets, by id or by title, or another one than the answer is for", async () => {
  await ask(`${name("Lantern order")}: which colour? And ${name("Table cards")}: which colour?`);
  await refused(ids["Lantern order"]!);
  await ask(`${name("Lantern order")}: which colour? The Table cards wait too.`);
  await refused(ids["Lantern order"]!);
  await ask(`${name("Lantern order")}: which colour?`);
  await refused(ids["Flower arch"]!);
  expect(await open(ids["Lantern order"]!)).toBe(1);
}, 90_000);

test("refused when another ticket's title holds this one's title and id, or a link to it", async () => {
  await ask(`Card for ${name("Garland")}: which card?`);
  await refused(ids.Garland!);
  await ask(`Which card for ${name("Garland")}?`);
  await refused(ids.Garland!);
  await ask(`See #/two/${ids["Table cards"]}: which link?`);
  await refused(ids["Table cards"]!);
}, 90_000);

test("refused when another ticket's question holds this one's title and id, and the reply quotes it", async () => {
  await ask(`One ticket asks: which paper for ${name("Flower arch")}?`);
  await refused(ids["Flower arch"]!);
}, 60_000);

test("refused while a card to delete tickets waits in the ticket; the title in the message still sends it", async () => {
  await ask(`${name("Old photos")}: delete them?`);
  await refused(ids["Old photos"]!, "Yes");
  const [r] = await k.say("Old photos: yes, delete them", [answer(ids["Old photos"]!)]);
  expect(r!.status).toBe(200);
}, 60_000);

test("refused while a card to delete a ticket can still be pressed, also when the user wrote in the ticket since", async () => {
  const old = await make("two", "Old banner", [done]);
  const attic = await make("two", "Attic", [
    { status: "questions", summary: "Asked.", text: "**Shall I delete the old banner?**", tools: [{ name: "mcp__ckanban__propose_delete", input: { ids: [old], reason: "Old" } }] },
    { status: "questions", summary: "Asked.", text: "**Only the banner. Delete it?**" }, { status: "questions", summary: "Asked.", text: "**It is gone. Which box next?**" }, done]);
  const write = async (text: string, runs: number) => {
    expect((await asUser(k.d.url, "POST", `${T("two")}/${attic}/chat`, { text, typed: true })).status).toBe(202);
    await settled(k.d, "two", attic, (t) => t.runCount >= runs && t.outcome === "needs_input");
    await quiet(); // its news line is there
  };
  await settled(k.d, "two", attic, (t) => t.outcome === "needs_input");
  await k.told(1, attic, worker);
  await write("Which ones?", 2);
  await ask(`Attic (${attic}): delete it?`);
  await refused(attic, "Yes");
  // Why, in the board's log: one word, nothing of what was said.
  expect(k.d.log()).toContain(`[board] chat page: two/${attic}: no plain answer (delete-card)\n`);
  // The ticket is gone, so nothing of the card is left to press.
  expect((await asUser(k.d.url, "DELETE", `${T("two")}/${old}`)).status).toBeLessThan(300);
  await write("I deleted it myself", 3);
  await ask(`Attic (${attic}): which box next?`);
  const [r] = await k.say("The blue one", [answer(attic)]);
  expect(r!.status, JSON.stringify(r!.data)).toBe(200);
}, 120_000);

test("refused while a task's message waits for Send on its main ticket's card, also with the task's title", async () => {
  await asUser(k.d.url, "PATCH", `${T("two")}/${PARTY}`, { status: "review" });
  expect((await asUser(k.d.url, "PATCH", `${T("two")}/${LETTER}`, { status: "ready" })).status).toBe(200);
  await settled(k.d, "two", LETTER, (t) => t.outcome === "needs_input");
  expect((await view(k.d, "two", PARTY)).sendCards.map((c: any) => [c.from, c.state])).toEqual([[LETTER, "waiting"]]);
  await k.told(1, PARTY);
  for (const text of ["Yes", "Letter to Mei: yes, send it"]) {
    await ask(`Letter to Mei (${LETTER}): shall it send the letter to Mei?`);
    const [r] = await k.say(text, [answer(LETTER)]);
    expect([text, r!.status, r!.data.error]).toEqual([text, 409, expect.stringContaining("Only the Send button")]);
  }
}, 90_000);

test("refused when the reply also started another ticket, whose row stands under it", async () => {
  await k.say("Start the ice stand", [{ method: "POST", path: T("one"), body: { title: "Ice stand", body: "Later", status: "backlog" } }], defaultId, `${name("Lantern order")}: which colour?`);
  await refused(ids["Lantern order"]!);
}, 60_000);

test("refused when the reply isn't the one right before the message, asks nothing, or stands in another teammate's chat", async () => {
  await ask(`${name("Lantern order")}: which colour?`);
  await ask("The market opens at nine.");
  await refused(ids["Lantern order"]!);
  await ask(`${name("Lantern order")} waits for you.`);
  await refused(ids["Lantern order"]!);
  await ask(`${name("Lantern order")}: which colour?`);
  await ask("Good morning!", rex);
  await refused(ids["Lantern order"]!, "Gold", rex);
}, 90_000);

test("refused when the message was written before the reply was there", async () => {
  const gate = k.s.gate("reply");
  const first = "What waits for me now?", second = "Silver, I think";
  writeFileSync(k.plan, JSON.stringify([
    { match: first, calls: [{ method: "GET", path: "/api/profiles", waitFile: gate.file }], text: `${name("Lantern order")}: which colour?` },
    { match: second, calls: [answer(ids["Lantern order"]!)] },
  ]));
  const send = (text: string) => asUser(k.d.url, "POST", `${chat}/messages`, { text, typed: true });
  expect((await send(first)).status).toBe(202);
  expect((await send(second)).data.waiting).toBe(1);
  gate.release();
  const out = `${k.plan.slice(0, -"plan.json".length)}out.jsonl`;
  const last = await until(() => { const l = existsSync(out) ? readFileSync(out, "utf8").trim().split("\n").map((x) => JSON.parse(x)) : []; return l.at(-1)?.path.endsWith("/answer") && l.at(-2)?.path === "/api/profiles" && l.at(-1); }, 30_000, "the second reply") as any;
  expect([last.status, JSON.parse(last.text).error]).toEqual([409, expect.stringContaining(REFUSED)]);
  await until(async () => !(await asUser(k.d.url, "GET", chat)).data.chat.running, 15_000, "the reply's end");
}, 60_000);

test("refused when the ticket asks something else by now, before any news of it", async () => {
  const id = ids["Cake box"]!;
  await ask(`${name("Cake box")}: which size?`);
  expect((await asUser(k.d.url, "POST", `${T("two")}/${id}/chat`, { text: "The large one", typed: true })).status).toBe(202);
  await until(async () => (await view(k.d, "two", id)).session?.openForm?.[0]?.question === "Which lid?", 20_000, "the second question");
  await settled(k.d, "two", id, (t) => t.session?.openQuestions === 1);
  await refused(id, "The blue one");
  expect(await open(id)).toBe(1);
}, 60_000);

test("refused when news stands between the reply and the message", async () => {
  await ask(`${name("Lantern order")}: which colour?`);
  const late = await make("two", "Late parcel", [blocked]);
  await k.told(1, late);
  await refused(ids["Lantern order"]!);
  expect(await open(ids["Lantern order"]!)).toBe(1);
}, 60_000);

test("a plain answer goes in, to a form and to a question in words, also with the title in bold; the other refusals stay", async () => {
  const goes = async (t: string, reply: string, text = "Gold") => {
    await ask(reply);
    const [r, again] = await k.say(text, [answer(ids[t]!), answer(ids[t]!)]);
    expect([t, r!.status, r!.data]).toEqual([t, 200, { ok: true, board: "two", ticketId: ids[t], title: t, text }]);
    expect(again!.data.error).toContain("already passed on");
    await settled(k.d, "two", ids[t]!, (x) => x.outcome === "done");
  };
  await goes("Window sign", `${name("Window sign")} asks: which colour, red or blue?`);
  await goes("Shop awning", `**Shop awning** (${ids["Shop awning"]}) asks: which colour?\n\nThen ${name("Shop awning")} goes on.`);
  await goes("Gift ribbon", `${name("Gift ribbon")}: which ribbon do you want?`);
  // A command (/clear is the page's own), and a ticket that asks nothing any more.
  await ask(`${name("Market stall")}: which colour?`);
  const [slash] = await k.say("/compact", [answer(ids["Market stall"]!)]);
  expect(slash!.data.error).toContain("would run as a command");
  await ask(`${name("Window sign")}: which colour?`);
  const [none] = await k.say("Green", [answer(ids["Window sign"]!)]);
  expect(none!.data.error).toContain("asks the user nothing now");
}, 120_000);

test("words the user didn't write go nowhere, also right after such a reply", async () => {
  await ask(`${name("Flower arch")}: which colour?`);
  const r = await k.d.api("POST", `${chat}/answer`, { board: "two", ticketId: ids["Flower arch"] });
  expect(r.status).toBe(403);
  expect(await open(ids["Flower arch"]!)).toBe(1);
}, 60_000);
