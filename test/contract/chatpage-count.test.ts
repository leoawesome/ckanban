/** The red count of a chat: a question somebody settled no longer counts, without the chat being opened (contracts/api.md, "Chat page"). */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { until } from "./daemon";
import { fixtureBot } from "./huddle-bots";
import { done, form, type Kit, start, T } from "./others-chat";
import { settled } from "./runs";
import { asUser } from "./user-browser";

let k: Kit;
let moss: string;
beforeAll(async () => {
  k = await start("count");
  moss = fixtureBot(k.d, "moss", { provider: "claude" }, "Moss");
}, 60_000);
afterAll(() => k?.stop(), 30_000);

const page = async () => (await asUser(k.d.url, "GET", "/api/chat-page")).data;
const count = async () => (await page()).chats.find((c: any) => c.bot === moss).fresh;
const hand = async (title: string, steps: any[]) => {
  const [r] = await k.say(`Start the ${title}`, [{ method: "POST", path: T("one"), body: { title, body: k.s.set(title.toLowerCase(), steps), status: "ready", mode: "auto", teammate: moss } }], moss);
  return r!.data.id as string;
};

test("a settled question takes its count away; other news and open questions keep theirs", async () => {
  const [a, b, c] = [await hand("Tables", [form("Which table?"), done]), await hand("Chairs", [form("Which chair?")]), await hand("Floors", [done])];
  for (const id of [a, b, c]) await k.told(1, id, moss);
  await until(async () => (await count()) === 3, 10_000, "three unread");
  const total = (await page()).fresh;
  // Answered on the ticket itself: the question's count goes, and that it is ready is news of its own.
  const open = (await asUser(k.d.url, "GET", `/api/chat-page/chats/${moss}`)).data.tickets[`one/${a}`].answer;
  expect((await asUser(k.d.url, "POST", `${T("one")}/${a}/chat`, { text: "The round one", answers: open.id })).status).toBe(202);
  await settled(k.d, "one", a, (t) => t.outcome === "done");
  await k.told(2, a, moss);
  expect(await count()).toBe(3);
  expect((await page()).fresh).toBe(total);
  // Settled without other news: one less, in the list and in the badge.
  expect((await asUser(k.d.url, "PATCH", `${T("one")}/${b}`, { status: "backlog" })).status).toBe(200);
  await until(async () => (await count()) === 2, 20_000, "one less");
  expect((await page()).fresh).toBe(total - 1);
}, 90_000);
