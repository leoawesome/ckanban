/** A ticket's question stands in the chat of the teammate who works on it, wherever the ticket was started (contracts/api.md, "Chat page"). */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { until } from "./daemon";
import { readJsonl } from "./files";
import { defaultId, fixtureBot } from "./huddle-bots";
import { settled, view } from "./runs";
import { T, asks, at, done, form, type Kit, quiet, start } from "./others-chat";
import { asUser } from "./user-browser";

let k: Kit;
let moss: string;
let fern: string;
beforeAll(async () => {
  k = await start("desk");
  moss = fixtureBot(k.d, "moss", { provider: "claude" }, "Moss");
  fern = fixtureBot(k.d, "fern", { provider: "claude" }, "Fern");
  await until(() => k.others()?.boards?.two, 20_000, "the first look");
}, 60_000);
afterAll(() => k?.stop(), 30_000);

const chat = async (bot = defaultId) => (await asUser(k.d.url, "GET", `/api/chat-page/chats/${bot}`)).data;
const page = async () => (await asUser(k.d.url, "GET", "/api/chat-page")).data;
const mate = async (bot: string) => (await page()).chats.find((c: any) => c.bot === bot);
const row = async (id: string) => (await asUser(k.d.url, "GET", `/api/chat-page/tickets?since=${at}`)).data.tickets.find((t: any) => t.id === id);
const read = (bot: string) => asUser(k.d.url, "POST", `/api/chat-page/chats/${bot}/seen`, {});
/** What `bot`'s reply hands out: a ticket worked by `who`. */
const hand = async (title: string, steps: any[], who: string, bot = defaultId) => {
  const [r] = await k.say(`Start the ${title}`, [{ method: "POST", path: T("one"), body: { title, body: k.s.set(title.toLowerCase(), steps), status: "ready", mode: "auto", teammate: who } }], bot);
  expect(r!.status).toBe(201);
  return r!.data.id as string;
};
const answer = (board: string, ticketId: string, bot: string) => ({ method: "POST", path: `/api/chat-page/chats/${bot}/answer`, body: { board, ticketId } });
/** What the teammate's chat heard; the ticket's own chat gets the same words, sometimes first and sometimes last. */
const heardByAi = (text: string): string => (readJsonl(k.d.env.FAKE_ARGS_FILE) as any[]).filter((x) => x.prompt?.startsWith(text) && !x.prompt.includes("ticket chat for")).at(-1)?.prompt ?? "";
const hide = async (hidden: string[]) => {
  const f = join(k.d.home, "bots-v1/active/index.json");
  const l = JSON.parse(readFileSync(f, "utf8"));
  writeFileSync(f, JSON.stringify({ ...l, revision: l.revision + 1, routing: { core: defaultId, boards: {}, ...l.routing, hidden } }));
  // The file was changed behind the board's back: a saved board makes it look again.
  expect((await k.d.api("PATCH", "/api/profiles/two", { name: "TWO" })).status).toBe(200);
};
const give = async (id: string, who: string) => {
  const r = await k.d.api("POST", `${T("one")}/${id}/desk/settings`, { who, model: null, effort: null });
  expect(r.status, r.text).toBe(200);
};

let roses: string;
test("the question stands with the teammate who works on it; the chat that handed it out has a quiet line without a count", async () => {
  roses = await hand("Roses", [form("Which rose?"), form("Which vase?"), done], moss);
  await k.told(1, roses, moss);
  await quiet();
  expect(k.news(roses, moss)).toEqual([["asks", "Roses", "Which rose?"]]);
  expect(k.news(roses)).toEqual([["asking", "Roses", "Which rose?"]]);
  const p = await page();
  expect(p.fresh).toBe(1);
  expect(p.chats.map((c: any) => [c.bot, c.fresh]).filter((c: any) => c[1])).toEqual([[moss, 1]]);
  expect((await mate(defaultId)).last.from).toBe("teammate");
  expect((await mate(moss)).last).toMatchObject({ from: "board", what: "asks" });
  expect((await chat()).tickets[`one/${roses}`]).toMatchObject({ state: "asks", who: moss, asksIn: moss });
  expect((await chat(moss)).tickets[`one/${roses}`]).toMatchObject({ asksIn: moss, by: defaultId, answer: { form: { questions: [{ question: "Which rose?" }] } } });
  expect(await row(roses)).toMatchObject({ by: defaultId, asksIn: moss });
}, 90_000);

test("an answer typed there reaches the ticket, which stays with the chat that handed it out: that one hears that it is ready", async () => {
  const [r] = await k.say("The red one", [answer("one", roses, moss)], moss);
  expect(r!.status, JSON.stringify(r)).toBe(200);
  expect(r!.data.text).toBe("The red one");
  const heard = heardByAi("The red one");
  expect(heard).toContain(`"Roses" (${roses}, board one) asks the user: "Which rose?"`);
  await k.told(2, roses, moss);
  expect((await row(roses)).by).toBe(defaultId);
  // The next one is answered in the form.
  const { answer: open } = (await chat(moss)).tickets[`one/${roses}`];
  expect((await asUser(k.d.url, "POST", `${T("one")}/${roses}/chat`, { text: "The tall vase", answers: open.id })).status).toBe(202);
  await settled(k.d, "one", roses, (t) => t.outcome === "done");
  await until(() => k.news(roses).some((l) => l[0] === "ready"), 20_000, "ready in the first chat");
  expect(k.news(roses, moss).map((l) => l[2])).toEqual(["Which rose?", "Which vase?"]);
  expect((await chat()).tickets[`one/${roses}`].asksIn ?? null).toBeNull();
}, 90_000);

test("the same teammate handed it out: one line in its chat, as before", async () => {
  const own = await hand("Lilies", [form("Which lily?")], moss, moss);
  await k.told(1, own, moss);
  await quiet();
  expect(k.news(own, moss)).toEqual([["asks", "Lilies", "Which lily?"]]);
  expect(k.news(own)).toEqual([]);
}, 60_000);

test("another teammate gets the ticket while it asks: the question moves there and counts once", async () => {
  await Promise.all([read(moss), read(fern), read(defaultId)]);
  const id = await hand("Tulips", [form("Which tulip?")], moss);
  await k.told(1, id, moss);
  await give(id, fern);
  await k.told(1, id, fern);
  await quiet();
  // Another teammate starts a chat of its own on the ticket, so the form is gone and the ticket still needs the answer.
  expect(k.news(id, fern)).toEqual([["asks", "Tulips", "Needs your answer"]]);
  expect(k.news(id, moss)).toEqual([["asks", "Tulips", "Which tulip?"], ["asking", "Tulips", "Needs your answer"]]);
  expect(k.news(id).map((l) => l[0])).toEqual(["asking", "asking"]);
  expect((await chat(moss)).tickets[`one/${id}`]).toMatchObject({ asksIn: fern });
  expect((await mate(moss)).fresh).toBe(0);
  expect((await mate(fern)).fresh).toBe(1);
  // The one it left can't take the user's words for it; the one that has it now can.
  const [no] = await k.say("Yellow it is", [answer("one", id, moss)], moss);
  expect(no!.status).toBe(409);
  const [yes] = await k.say("Yellow ones", [answer("one", id, fern)], fern);
  expect(yes!.status, JSON.stringify(yes)).toBe(200);
}, 120_000);

test("a teammate without a chat on the page: the question stays with the chat that handed it out and says who asks; hidden meanwhile it comes back there", async () => {
  const id = await hand("Daisies", [form("Which daisy?")], fern);
  await k.told(1, id, fern);
  try {
    await hide([fern]);
    await until(() => k.news(id).some((l) => l[0] === "asks"), 20_000, "the question back");
    expect((await chat()).tickets[`one/${id}`]).toMatchObject({ asksIn: defaultId, whoName: "Fern" });
    const next = await hand("Asters", [form("Which aster?")], moss);
    await hide([fern, moss]);
    await until(() => k.news(next).some((l) => l[0] === "asks"), 20_000, "the question of a hidden one");
    await hide([]);
    // They are back: so are their questions.
    await until(() => k.news(id, fern).filter((l) => l[0] === "asks").length === 2 && k.news(next, moss).at(-1)?.[0] === "asks", 20_000, "the questions with them again");
  } finally { await hide([]); }
}, 90_000);

test("a ticket no chat handed out asks with the teammate at its desk only; stuck stays with the main one; a restart tells nothing twice", async () => {
  const id = await k.make("two", "Pansies", [form("Which pansy?"), done], { teammate: moss });
  const stuck = await k.make("two", "Violets", [{ status: "blocked", summary: "No key.", text: "The key is missing." }], { teammate: moss });
  await Promise.all([k.told(1, id, moss), k.told(1, stuck)]);
  await quiet();
  expect(k.news(id)).toEqual([]);
  expect(k.news(stuck, moss)).toEqual([]);
  expect(await row(id)).toMatchObject({ asksIn: moss });
  expect((await row(id)).by ?? null).toBeNull();
  const before = [k.news(), k.news(undefined, moss), k.news(undefined, fern)];
  k.d.kill();
  await k.d.exited();
  await k.d.respawn();
  await quiet();
  expect([k.news(), k.news(undefined, moss), k.news(undefined, fern)]).toEqual(before);
  const [r] = await k.say("The blue pansy", [answer("two", id, moss)], moss);
  expect(r!.status, JSON.stringify(r)).toBe(200);
  await settled(k.d, "two", id, (t) => t.outcome === "done");
  // Nobody had started it: from the answer on it reports to the chat that got it.
  await until(() => k.news(id, moss).at(-1)?.[0] === "ready", 20_000, "ready in the chat that answered");
  expect((await view(k.d, "two", id)).session.openQuestions ?? 0).toBe(0);
}, 120_000);

test("a chat takes over a ticket by writing to it: later news stands there, its questions with the one who works on it", async () => {
  const id = await k.make("one", "Poppies", [form("Which poppy?"), done], { teammate: moss });
  await asks(k, "one", id);
  await k.told(1, id, moss);
  k.s.set("poppies", [form("Which field?"), done]);
  await k.say("Fern, look after the poppies", [{ method: "POST", path: `${T("one")}/${id}/chat`, body: { text: "How far are you?" } }], fern);
  await k.told(2, id, moss);
  expect(k.news(id, moss).at(-1)).toEqual(["asks", "Poppies", "Which field?"]);
  expect(k.news(id, fern)).toEqual([["asking", "Poppies", "Which field?"]]);
  expect((await row(id)).by).toBe(fern);
}, 90_000);
