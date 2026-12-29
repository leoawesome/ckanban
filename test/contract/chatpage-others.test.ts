/** A ticket no chat handed out asks in the main teammate's chat, once, and is never that chat's own (contracts/api.md, "Chat page"). */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { readJsonl } from "./files";
import { until } from "./daemon";
import { defaultId } from "./huddle-bots";
import { settled, view } from "./runs";
import { T, asks, at, blocked, done, form, type Kit, quiet, seed, start } from "./others-chat";
import { asUser } from "./user-browser";

const chat = `/api/chat-page/chats/${defaultId}`;
const OLD = Array.from({ length: 10 }, (_, i) => `t_20261201_old${i}`);
const TRACKED = "t_20261201_trac";
let k: Kit;
const ids: Record<string, string> = {};

beforeAll(async () => {
  k = await start("others", (home, s) => {
    for (const [i, id] of OLD.entries()) seed(home, i % 2 ? "two" : "one", id, `Old question ${i}`, `status: review\noutcome: needs_input\nrunEndedAt: ${at}\n`, s.set(id, [form("Which shelf now?"), done]));
    seed(home, "one", TRACKED, "Tracked delivery", `status: review\noutcome: blocked\nrunEndedAt: ${at}\ntracking: {"on":true,"since":"${at}"}\n`);
  });
}, 60_000);
afterAll(() => k?.stop(), 30_000);

const heardByAi = (text: string): string => (readJsonl(k.d.env.FAKE_ARGS_FILE) as any[]).filter((x) => x.prompt?.startsWith(text)).at(-1)?.prompt ?? "";

test("ten tickets that wait at the first start write nothing; Tracking only stays quiet, also once it is switched off", async () => {
  await until(() => Object.keys(k.others()?.boards ?? {}).length === 2, 20_000, "the first look");
  expect((await asUser(k.d.url, "GET", `/api/chat-page/tickets?since=${at}`)).data.tickets.filter((t: any) => t.state === "asks")).toHaveLength(10);
  expect((await k.d.api("PATCH", `${T("one")}/${TRACKED}`, { tracking: false })).status).toBe(200);
  await quiet();
  expect(k.news()).toEqual([]);
  // From now on it is a ticket like any other: what it asks next is told.
  await asUser(k.d.url, "POST", `${T("one")}/${TRACKED}/chat`, { text: `Go on ${k.s.set("tracked", [form("Which door?")])}`, typed: true });
  await k.told(1, TRACKED);
  expect(k.news()).toEqual([["asks", "Tracked delivery", "Which door?"]]);
}, 60_000);

test("a ticket made on a board asks, gets stuck or is ready: one line for the first two, none for the rest", async () => {
  const [cakes, oven, roses, ribbons, plan, nap] = await Promise.all([
    k.make("two", "Cakes", [form("Which colour?"), form("Which box?"), done]),
    k.make("one", "Oven", [blocked]),
    k.make("two", "Roses", [done]),
    k.make("one", "Ribbons", [{ ...done, calls: [{ method: "PATCH", path: `${T("one")}/{ticket}`, body: { status: "done" } }] }]),
    k.make("one", "Plan", [{ text: "Here is the plan." }], { status: "planning" }),
    k.make("one", "Nap", [{ ...form("Which bed?"), waitFile: k.s.gate("nap").file }]),
  ]);
  Object.assign(ids, { cakes, oven, roses, ribbons, plan, nap });
  await k.d.api("POST", `${T("one")}/${plan}/chat`, { text: "Plan it" });
  // One of the ten that waited at the start asks something new.
  await asUser(k.d.url, "POST", `${T("one")}/${OLD[0]}/chat`, { text: `The left one [fake:${OLD[0]}]`, typed: true });
  // Snoozed at once, so before a line could come.
  k.s.gate("nap").release();
  await asks(k, "one", nap);
  expect((await k.d.api("POST", `${T("one")}/${nap}/snooze`, { hours: 2 })).status).toBe(200);
  await Promise.all([k.told(1, cakes), k.told(1, oven), k.told(1, OLD[0]!)]);
  await quiet();
  expect(k.news().sort()).toEqual([["asks", "Cakes", "Which colour?"], ["asks", "Old question 0", "Which shelf now?"], ["asks", "Tracked delivery", "Which door?"], ["stuck", "Oven", "The oven key is missing."]]);
  const page = (await asUser(k.d.url, "GET", "/api/chat-page")).data;
  expect(page.fresh).toBe(4);
  // The row has the question to answer in place; the ticket is still no chat's.
  const v = (await asUser(k.d.url, "GET", chat)).data;
  expect(v.tickets[`two/${cakes}`]).toMatchObject({ state: "asks", answer: { form: { questions: [{ question: "Which colour?" }] } } });
  const row = (await asUser(k.d.url, "GET", `/api/chat-page/tickets?since=${at}`)).data.tickets.find((t: any) => t.id === cakes);
  expect(row.by ?? null).toBeNull();
}, 90_000);

test("it woke nobody; with the next message the teammate hears of what it works on, and passes on words for that only", async () => {
  expect((await asUser(k.d.url, "GET", chat)).data.entries.filter((e: any) => e.kind === "reply")).toEqual([]);
  const [r] = await k.say("Blue please", [{ method: "POST", path: `${chat}/answer`, body: { board: "one", ticketId: ids.oven } }]);
  expect(r!.status).toBe(409);
  expect(r!.data.error).toBe("That ticket asks the user nothing now.");
  expect((await view(k.d, "two", ids.cakes!)).session.openQuestions).toBe(1);
  // The default teammate works on both of them.
  const [own, mine] = heardByAi("Blue please").split("Tickets you work on that weren't started from this chat");
  expect(mine).toContain(`"Cakes" (${ids.cakes}, board two) asks the user: "Which colour?"`);
  expect(own).not.toContain(ids.cakes!);
}, 60_000);

test("the user's answer in the row goes straight to the ticket; its next question is told, and a restart tells nothing twice", async () => {
  const { answer } = (await asUser(k.d.url, "GET", chat)).data.tickets[`two/${ids.cakes}`];
  const r = await asUser(k.d.url, "POST", `${T("two")}/${ids.cakes}/chat`, { text: "My answers:\n- Which colour? → Blue", answers: answer.id }, { headers: { "x-ckanban-source": "ui" } });
  expect(r.status, r.text).toBe(202);
  await k.told(2, ids.cakes!);
  expect(k.s.runs("cakes")[1]!.prompt).toStartWith("My answers:");
  const before = k.news();
  expect(before.at(-1)).toEqual(["asks", "Cakes", "Which box?"]);
  k.d.kill();
  await k.d.exited();
  await k.d.respawn();
  await quiet();
  expect(k.news()).toEqual(before);
  // Answered, it is out of the saved list again once it is finished.
  await asUser(k.d.url, "POST", `${T("two")}/${ids.cakes}/chat`, { text: "The round box", typed: true });
  await settled(k.d, "two", ids.cakes!, (t) => t.outcome === "done");
  await until(() => !k.others().boards.two[ids.cakes!], 15_000, "the entry to go");
  expect(k.news()).toEqual(before);
}, 90_000);
