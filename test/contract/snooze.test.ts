/** What ends a snooze and what doesn't, seen the same in the Inbox, on the Chat page and in alerts (contracts/api.md, "/snooze"). */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { until } from "./daemon";
import { defaultId } from "./huddle-bots";
import { T, asks, at, done, form, type Kit, quiet, start } from "./others-chat";
import type { Step } from "./runs";
import { MANY_USER_REQUESTS_MS, asUser } from "./user-browser";

let k: Kit;
let n = 0;
beforeAll(async () => { k = await start("snooze"); }, 60_000);
afterAll(() => k?.stop(), 30_000);

const urgent = (question: string): Step => {
  const f = form(question) as any;
  return { ...f, tools: [{ ...f.tools[0], input: { ...f.tools[0].input, urgent: true, why: "Customers are billed twice." } }] };
};
const path = (id: string) => `${T("one")}/${id}`;
const snooze = async (id: string, body: object = { hours: 1 }) => {
  const r = await k.d.api("POST", `${path(id)}/snooze`, body);
  expect(r.status, r.text).toBe(200);
};
const inbox = async (id: string) => (await k.d.api("GET", "/api/inbox")).data.find((r: any) => r.id === id);
const listed = async (id: string) => (await asUser(k.d.url, "GET", `/api/chat-page/tickets?since=${at}`)).data.tickets.find((t: any) => t.id === id);
/** Another ticket's teammate writes to it: a new run and reply that the user had no part in. */
const poke = (id: string, text: string) => k.make("one", `Poke ${++n}`, [{ ...done, calls: [{ method: "POST", path: `${path(id)}/chat`, body: { text } }] }]);
const asksNow = (id: string, question: string) => until(async () => (await inbox(id))?.ask === question, 30_000, question);

test("a new run, a new reply and a new normal question keep a snooze; a new urgent question ends it", async () => {
  const id = await k.make("one", "Nap", [form("Which bed?"), form("Which pillow?"), urgent("Stop the billing?")]);
  await asks(k, "one", id);
  await snooze(id);
  const until1 = (await inbox(id)).snoozedUntil;
  expect(Date.parse(until1)).toBeGreaterThan(Date.now() + 3_000_000);
  expect(await listed(id)).toMatchObject({ state: "snoozed", snoozedUntil: until1, ask: null, answer: null });

  await poke(id, "How is it?");
  // What it needs at that moment, still put off.
  await asksNow(id, "Which pillow?");
  await quiet();
  expect((await inbox(id)).snoozedUntil).toBe(until1);
  expect((await listed(id)).state).toBe("snoozed");
  expect(k.news(id).filter((l) => l[2] === "Which pillow?")).toEqual([]);

  await poke(id, "And now?");
  await asksNow(id, "Stop the billing?");
  await until(async () => !(await inbox(id)).snoozedUntil, 20_000, "the urgent question to end the snooze");
  // The alert itself goes through the AI that watches them: rust/board/crates/helper/tests/all/helper_snooze.rs.
  await until(() => k.news(id).some((l) => l[2] === "Stop the billing?"), 20_000, "the line in the chat");
  expect((await listed(id)).state).toBe("asks");
}, 150_000);

test("another finished result keeps the snooze of a ticket that is ready to check", async () => {
  const id = await k.make("one", "Rest", [done, done]);
  await until(async () => (await inbox(id))?.attention.kind === "review", 30_000, "the first result");
  await snooze(id);
  const { snoozedUntil } = await inbox(id);
  await poke(id, "Do it again");
  await until(async () => (await k.d.api("GET", path(id))).data.runCount === 2 && !(await k.d.api("GET", path(id))).data.running, 30_000, "the second run");
  await quiet();
  expect(await inbox(id)).toMatchObject({ attention: { kind: "review" }, snoozedUntil });
}, 90_000);

test("an urgent question that was open already doesn't end it; at its end it comes back with what it needs then", async () => {
  const id = await k.make("one", "Till", [urgent("Refund them now?"), form("Which refund?")]);
  await asks(k, "one", id);
  await quiet();
  await snooze(id, { hours: 25 / 3600 });
  await quiet();
  expect((await inbox(id)).snoozedUntil).toBeString();
  await poke(id, "How is it?");
  await asksNow(id, "Which refund?");
  expect((await inbox(id)).snoozedUntil).toBeString();
  expect(k.news(id).map((l) => l[2])).not.toContain("Which refund?");
  await until(async () => !(await inbox(id)).snoozedUntil, 30_000, "its end");
  expect(await listed(id)).toMatchObject({ state: "asks", answer: { form: { questions: [{ question: "Which refund?" }] } } });
  // Nothing happened on the ticket at that moment, and the chat hears of it all the same.
  await until(() => k.news(id).some((l) => l[2] === "Which refund?"), 20_000, "the line in the chat");
}, 150_000);

test("the user's own answer, message, comment, start or move ends it; opening it to read doesn't", async () => {
  const id = await k.make("one", "Hands", Array.from({ length: 6 }, (_, i) => form(`Question ${i}?`)));
  await asks(k, "one", id);
  const snoozed = async () => !!(await k.d.api("GET", path(id))).data.snooze;
  const ui = (method: string, rest: string, body: unknown) => asUser(k.d.url, method, `${path(id)}${rest}`, body, { headers: { "x-ckanban-source": "ui" } });

  await snooze(id);
  expect((await ui("POST", "/seen", {})).status).toBe(200);
  expect((await ui("PATCH", "", { title: "Hands on" })).status).toBe(200);
  expect(await snoozed()).toBe(true);

  const view = (await asUser(k.d.url, "GET", `/api/chat-page/chats/${defaultId}`)).data.tickets[`one/${id}`];
  if (view) expect(view).toMatchObject({ state: "snoozed", ask: null, answer: null });

  const sent = await ui("POST", "/chat", { text: "Go on", typed: true });
  expect(sent.status, sent.text).toBe(202);
  expect(sent.data.snooze ?? null).toBeNull();
  expect(await snoozed()).toBe(false);
  await asksNow(id, "Question 1?");

  await snooze(id);
  expect((await ui("POST", "/comments", { text: "Not today" })).status).toBe(201);
  expect(await snoozed()).toBe(false);

  await snooze(id);
  expect((await ui("PATCH", "", { status: "planning" })).status).toBe(200);
  expect(await snoozed()).toBe(false);

  await snooze(id);
  expect((await ui("PATCH", "", { status: "ready" })).status).toBe(200);
  expect(await snoozed()).toBe(false);
}, MANY_USER_REQUESTS_MS);
