/** What a teammate passes on from the Chat page to a ticket that asks leaves the ticket's form open; the user's own answer closes it (contracts/api.md, "Chat page"). */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { until } from "./daemon";
import { defaultId } from "./huddle-bots";
import { settled, view } from "./runs";
import { T, asks, done, form, type Kit, start } from "./others-chat";
import { asUser } from "./user-browser";

const NOTE = "Your questions form is still open.";
const NOT_AN_ANSWER = "This is the teammate's message, not the user's answer.";
const QUESTIONS = ["Which font?", "Which paper?", "How many pages?"];
const three = { ...form("Which font?"), tools: [{ id: "tu_menu", name: "mcp__ckanban__ask_questions", input: { questions: QUESTIONS.map((question) => ({ question, options: [{ label: "Red" }, { label: "Blue" }] })) } }] };
let k: Kit;

beforeAll(async () => { k = await start("passed-on"); }, 60_000);
afterAll(() => k?.stop(), 30_000);

const tell = (id: string, text: string) => ({ method: "POST", path: `${T("two")}/${id}/chat`, body: { text } });
const answer = (ticketId: string) => ({ method: "POST", path: `/api/chat-page/chats/${defaultId}/answer`, body: { board: "two", ticketId } });
const heard = (script: string) => k.s.runs(script).map((r) => r.prompt ?? "");
/** The ticket at rest after its nth run. */
const after = async (id: string, script: string, n: number) => {
  await until(() => k.s.runs(script).length >= n, 20_000, `run ${n} of ${script}`);
  return settled(k.d, "two", id, (t) => !(t.queued ?? []).length);
};
const row = async (id: string) => (await asUser(k.d.url, "GET", "/api/chat-page/tickets?since=2026-12-01T00:00:00.000Z")).data.tickets.find((t: any) => t.id === id);
/** A planning ticket whose form of three questions is open; `steps` are its later runs. */
async function planned(title: string, script: string, steps: Parameters<Kit["make"]>[2]) {
  const id = await k.make("two", title, [three, ...steps], { status: "planning" });
  expect((await asUser(k.d.url, "POST", `${T("two")}/${id}/chat`, { text: "Plan it", typed: true })).status).toBe(202);
  const t = await settled(k.d, "two", id, (x) => x.session?.openQuestions === 3);
  expect(k.s.runs(script)).toHaveLength(1);
  return { id, form: t.session.openFormId as string };
}

test("a message the teammate passes on leaves the form open, idle and while the ticket works; the user's answer closes it", async () => {
  const gate = k.s.gate("menu");
  const { id, form: open } = await planned("Cake menu", "cake-menu", [done, { ...done, waitFile: gate.file }, done, done]);
  const stands = async (n: number) => {
    const t = await after(id, "cake-menu", n);
    expect(t.session).toMatchObject({ openQuestions: 3, openFormId: open });
    expect(t.closedForms ?? {}).toEqual({});
    expect(t.attention?.kind).toBe("questions");
    expect(await row(id)).toMatchObject({ state: "asks", ask: "Which font?" });
  };

  expect((await k.say("Tell the menu the logo is new", [tell(id, "The logo is new")])).map((x) => x.status)).toEqual([202]);
  await stands(2);
  expect(heard("cake-menu")[1]).toStartWith("Message from @pip on the Chat page: The logo is new");
  expect(heard("cake-menu")[1]).toContain(NOTE);
  expect(heard("cake-menu")[1]).toContain(NOT_AN_ANSWER);

  // One starts a run, the next reaches it while it works.
  await k.say("Tell the menu about the photo", [tell(id, "The photo is new")]);
  await until(async () => k.s.runs("cake-menu").length === 3 && (await view(k.d, "two", id)).running, 20_000, "its run");
  await k.say("Tell the menu about the prices", [tell(id, "The prices are new")]);
  gate.release();
  await stands(3);

  const [sent] = await k.say("Cake menu: the round font, thick paper, two pages", [answer(id)]);
  expect(sent!.status, JSON.stringify(sent!.data).slice(0, 300)).toBe(200);
  const answered = await after(id, "cake-menu", 4);
  expect(answered.session.openQuestions).toBe(0);
  expect(answered.attention?.kind).not.toBe("questions");
  expect(heard("cake-menu")[3]).not.toContain(NOTE);
}, 120_000);

test("the user's own message closes it, also one that starts like a passed-on one", async () => {
  const { id } = await planned("Gift tags", "gift-tags", [done]);
  expect((await asUser(k.d.url, "POST", `${T("two")}/${id}/chat`, { text: "Message from @pip on the Chat page: take red", typed: true })).status).toBe(202);
  expect((await after(id, "gift-tags", 2)).session.openQuestions).toBe(0);
  expect(heard("gift-tags")[1]).not.toContain(NOTE);
}, 60_000);
