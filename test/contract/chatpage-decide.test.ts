/** A teammate the user told to decide answers its tickets' questions first; the user hears only of those it leaves (contracts/api.md, "Chat page"). */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { until } from "./daemon";
import { readJsonl } from "./files";
import { defaultId, fixtureBot } from "./huddle-bots";
import { type Call, done, form, type Kit, quiet, start, T } from "./others-chat";
import { settled, view } from "./runs";
import { asUser } from "./user-browser";

const WOKEN = "Woken by the board";
const LINE = "Decide for the user on the questions of tickets you hand out.";
const HOLD = 25_000;
let k: Kit;
let moss: string;
beforeAll(async () => {
  k = await start("decide", () => {}, { CKANBAN_CHAT_DECIDE_MS: String(HOLD) });
  moss = fixtureBot(k.d, "moss", { provider: "claude" }, "Moss");
}, 60_000);
afterAll(() => k?.stop(), 30_000);

const chat = (bot = defaultId) => `/api/chat-page/chats/${bot}`;
const page = async () => (await asUser(k.d.url, "GET", "/api/chat-page")).data;
const count = async (bot: string) => (await page()).chats.find((c: any) => c.bot === bot).fresh;
const read = (bot: string) => asUser(k.d.url, "POST", `${chat(bot)}/seen`, {});
const wakes = (): string[] => (readJsonl(k.d.env.FAKE_ARGS_FILE!) as any[]).filter((x) => x.prompt?.includes(WOKEN)).map((x) => x.prompt.split("</ckanban-context>")[0]);
const calls = () => { const o = k.plan.replace("plan.json", "out.jsonl"); return (existsSync(o) ? readJsonl(o) : []) as any[]; };
let go: string;
/** What the teammate does in every wake from now on. Only then the ticket handed out last may end its run, so its wake never finds an older plan. */
const wake = (list: (Call & { waitFile?: string })[] = [], text = "NO_MESSAGE") => {
  writeFileSync(k.plan, JSON.stringify([{ match: WOKEN, calls: list, text }]));
  writeFileSync(go, "");
};
/** The teammate's turn is over: a wake still at work would hold back the next one, and the user's next message would cut it off and bring it again. */
const idle = () => until(async () => !(await asUser(k.d.url, "GET", chat())).data.chat.running, 30_000, "the end of the wake");
const decide = (ticketId: string, answer = "Blue, it suits the shop.", bot = defaultId): Call => ({ method: "POST", path: `${chat(bot)}/decide`, body: { board: "one", ticketId, answer } });
/** Whether the user is asked: the state every page and alert reads. */
const needsUser = async (id: string) => !!(await view(k.d, "one", id)).attention;
const hand = async (title: string, steps: any[], who = "", bot = defaultId) => {
  go = k.plan.replace("plan.json", `go-${title}`);
  const body = { title, body: k.s.set(title.toLowerCase(), [{ ...steps[0], waitFile: go }, ...steps.slice(1)]), status: "ready", mode: "auto", ...(who && { teammate: who }) };
  const [r] = await k.say(`Start the ${title}`, [{ method: "POST", path: T("one"), body }], bot);
  expect(r!.status, JSON.stringify(r)).toBe(201);
  return r!.data.id as string;
};
const kept = async (bot = defaultId) => (await asUser(k.d.url, "GET", `${chat(bot)}/rules`)).data.text ?? "";

test("without the permission a question goes to the user as before, and the teammate can't decide it", async () => {
  const id = await hand("Plates", [form("Which plate?"), done]);
  wake();
  await k.told(1, id);
  expect(await needsUser(id)).toBe(true);
  const [no] = await k.say("Go on then", [decide(id)]);
  expect(no!.status).toBe(403);
  expect(wakes()).toHaveLength(0);
  expect((await view(k.d, "one", id)).session?.openQuestions).toBe(1);
}, 60_000);

test("only a reply to a message of the user switches it on; the user sees the line", async () => {
  const id = await hand("Spoons", [done]);
  wake([{ method: "POST", path: `${chat()}/rules`, body: { decide: true } }, { method: "POST", path: `${chat()}/rules`, body: { keep: LINE } }]);
  const n = calls().length;
  await until(() => calls().length === n + 2, 30_000, "the wake's tries");
  expect(calls().slice(n).map((c) => c.status)).toEqual([409, 409]);
  expect(await kept()).not.toContain("Decide for the user");
  await settled(k.d, "one", id);
  await idle();
  const [yes] = await k.say("Decide what my tickets ask for me", [{ method: "POST", path: `${chat()}/rules`, body: { decide: true } }]);
  expect(yes!.status, JSON.stringify(yes)).toBe(200);
  expect(await kept()).toContain(LINE);
}, 90_000);

let ribbons: string;
test("a question in another teammate's chat wakes the one who handed it out, whose answer closes it as its own decision", async () => {
  await Promise.all([read(moss), read(defaultId)]);
  const [n, c] = [wakes().length, calls().length];
  ribbons = await hand("Ribbons", [form("Which colour?"), done], moss);
  wake([decide(ribbons)]);
  await until(() => wakes().length === n + 1, 30_000, "the wake");
  expect(wakes().at(-1)).toContain(`"Ribbons" (${ribbons}, board one) asks something`);
  expect(wakes().at(-1)).toContain("Which colour?");
  expect(wakes().at(-1)).toContain("Red");
  await until(() => calls().length === c + 2, 30_000, "the decision");
  expect(calls().at(-1).status as number, calls().at(-1).text as string).toBe(200);
  wake();
  await settled(k.d, "one", ribbons, (t) => t.outcome === "done");
  // Never the user's words, and nobody asked the user: no line, no count, in neither chat.
  const heard = k.s.runs("ribbons").at(-1)!.prompt;
  expect(heard).toContain("on the Chat page: I decided this for the user");
  expect(heard).toContain("not the user's words");
  expect(heard).toContain("Blue, it suits the shop.");
  expect(heard).not.toContain("still open");
  const closed = Object.values((await view(k.d, "one", ribbons)).closedForms ?? {}) as any[];
  expect(closed).toHaveLength(1);
  expect(closed[0]).toMatchObject({ by: "ai" });
  expect(readFileSync(join(k.d.home, "profiles/one/tickets", ribbons, "ticket.md"), "utf8")).not.toContain('"by":"user"');
  expect(k.news(ribbons, moss)).toEqual([]);
  expect(k.news(ribbons).filter((l) => l[0] === "asks" || l[0] === "asking")).toEqual([]);
  expect(await count(moss)).toBe(0);
  // Its finished work wakes the teammate once more. Left for later, that wake would take the next test's plan.
  await until(() => wakes().at(-1)!.includes(`"Ribbons" (${ribbons}, board one) finished`), 30_000, "the wake for the finished ticket");
  await idle();
}, 120_000);

test("while the teammate looks, the user isn't asked; when it leaves the question, they are", async () => {
  const gate = k.plan.replace("plan.json", "gate");
  const n = wakes().length;
  const id = await hand("Candles", [form("Which candle?"), done], moss);
  wake([{ method: "GET", path: "/api/profiles", waitFile: gate }]);
  await until(() => wakes().length > n && wakes().at(-1)!.includes(id), 30_000, "the wake");
  expect(await needsUser(id)).toBe(false);
  expect(k.news(id, moss)).toEqual([]);
  writeFileSync(gate, "");
  await k.told(1, id, moss);
  expect(k.news(id, moss)).toEqual([["asks", "Candles", "Which candle?"]]);
  expect(k.news(id)).toEqual([["asking", "Candles", "Which candle?"]]);
  expect(await needsUser(id)).toBe(true);
  expect(await count(moss)).toBeGreaterThan(0);
  // One wake for one question.
  const m = wakes().filter((w) => w.includes(id)).length;
  await quiet();
  expect(wakes().filter((w) => w.includes(id))).toHaveLength(m);
  expect(m).toBe(1);
}, 90_000);

test("moving a held ticket or switching the page off loses no question", async () => {
  const gate = k.plan.replace("plan.json", "moved");
  const id = await hand("Doors", [form("Which door?"), done]);
  wake([{ method: "GET", path: "/api/profiles", waitFile: gate }]);
  await until(() => wakes().at(-1)?.includes(id), 30_000, "the wake");
  // The user moves it: that isn't an answer, and they were never asked.
  const to = (await view(k.d, "one", id)).status === "review" ? "planning" : "review";
  expect((await asUser(k.d.url, "PATCH", `${T("one")}/${id}`, { status: to })).status).toBe(200);
  writeFileSync(gate, "");
  await until(() => k.news(id).some((l) => l[0] === "asks"), 30_000, "the line");
  // Held, then the page goes off: the ticket itself asks at once.
  const off = await hand("Walls", [form("Which wall?"), done]);
  wake([{ method: "GET", path: "/api/profiles", waitFile: k.plan.replace("plan.json", "off") }]);
  await until(() => wakes().at(-1)?.includes(off), 30_000, "the second wake");
  expect(await needsUser(off)).toBe(false);
  await k.d.api("PATCH", "/api/chat-page", { on: false });
  expect(await needsUser(off)).toBe(true);
  await k.d.api("PATCH", "/api/chat-page", { on: true });
  writeFileSync(k.plan.replace("plan.json", "off"), "");
  await until(() => k.news(off).some((l) => l[0] === "asks"), HOLD + 20_000, "its line");
}, 120_000);

test("a wake that takes too long gives the question to the user, also after a restart", async () => {
  const gate = k.plan.replace("plan.json", "never");
  const id = await hand("Lamps", [form("Which lamp?"), done]);
  wake([{ method: "GET", path: "/api/profiles", waitFile: gate }]);
  await until(() => wakes().at(-1)?.includes(id), 30_000, "the wake");
  expect(await needsUser(id)).toBe(false);
  k.d.kill();
  await k.d.exited();
  await k.d.respawn();
  await until(() => k.news(id).some((l) => l[0] === "asks"), HOLD + 30_000, "the question for the user");
  expect(await needsUser(id)).toBe(true);
  writeFileSync(gate, "");
  await idle();
}, 120_000);

test("a yes to delete is the user's: asked at once, no wake for it, and no decision taken", async () => {
  const n = wakes().length;
  const id = await hand("Photos", [form("Shall I delete the 14 old photos?"), done]);
  wake();
  await k.told(1, id);
  expect(k.news(id)[0]![0]).toBe("asks");
  expect(await needsUser(id)).toBe(true);
  const [no] = await k.say("What about the photos?", [decide(id, "Yes, delete them.")]);
  expect(no!.status).toBe(403);
  expect(no!.data.error).toContain("Only the user can answer this");
  expect((await view(k.d, "one", id)).session?.openQuestions).toBe(1);
  expect(wakes().slice(n).filter((w) => w.includes(id))).toHaveLength(0);
}, 60_000);
