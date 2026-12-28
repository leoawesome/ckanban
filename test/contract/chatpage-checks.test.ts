/** Tickets that only wait for their own next check: they need nobody, and the Chat page lists them as waiting with that check (contracts/api.md, "Chat page"). */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { until } from "./daemon";
import { defaultId } from "./huddle-bots";
import { asks, at, form, type Kit, seed, start, T } from "./others-chat";
import { type Step, view } from "./runs";
import { asUser } from "./user-browser";

const id = (n: string) => `t_20261201_${n}`;
const check = (dueAt: string, more: object = {}) => `followUp: ${JSON.stringify({ dueAt, note: "Look for the answer", cancelOnReply: false, setAt: at, ...more })}\n`;
const quietReply: Step = { status: "done", summary: "Nothing new.", text: "The baker hasn't answered yet. I look again later." };
const QUESTION = "Shall I write to the owner instead?";
let k: Kit;

const list = async (): Promise<any[]> => (await asUser(k.d.url, "GET", `/api/chat-page/tickets?since=2026-12-02T00:00:00.000Z`)).data.tickets;
const row = async (t: string) => (await list()).find((x) => x.id === t);
const inbox = async (): Promise<string[]> => (await k.d.api("GET", "/api/inbox")).data.map((r: any) => r.id);
const later = async (board: string, t: string, after = "3h") => expect((await k.d.api("POST", `${T(board)}/${t}/follow-up`, { after, note: "Look for the answer" })).status).toBeLessThan(300);
/** The check comes now: its run ends, and sets the next one. */
async function checked(board: string, t: string, name: string) {
  const n = k.s.runs(name).length;
  expect((await k.d.api("POST", `${T(board)}/${t}/follow-up/now`, {})).status).toBeLessThan(300);
  await until(async () => k.s.runs(name).length > n && !(await view(k.d, board, t)).running, 20_000, `the check of ${name}`);
  await later(board, t);
}
/** A ticket in Planning whose replies follow `steps`, after its first one. */
async function planned(board: string, title: string, steps: Step[]) {
  const t = await k.make(board, title, steps, { status: "planning" });
  await until(async () => { const v = await view(k.d, board, t); return !v.running && v.session?.lastMessage?.role === "assistant"; }, 45_000, title);
  return t;
}

beforeAll(async () => {
  k = await start("checks", (home) => {
    const put = (n: string, board: string, title: string, extra: string) => seed(home, board, id(n), title, extra);
    put("track", "two", "Domain", `status: review\ntracking: ${JSON.stringify({ on: true, since: at })}\n${check("2099-01-03T09:00:00.000Z")}`);
    put("start", "one", "Oven page", `status: review\noutcome: done\n${check("2099-01-01T09:00:00.000Z", { wait: { kind: "restart" }, setAt: "2098-01-01T00:00:00.000Z" })}`);
    put("back", "one", "Ribbons", `status: backlog\n${check("2099-01-02T09:00:00.000Z")}`);
    // These stand elsewhere, or nowhere.
    put("check", "one", "Finished sign", `status: review\noutcome: done\n${check("2099-01-02T09:00:00.000Z")}`);
    put("over", "one", "Vases", `status: done\ndoneAt: ${at}\n${check("2099-01-02T09:00:00.000Z")}`);
    put("nap", "one", "Gift tags", `status: review\nsnooze: ${JSON.stringify({ until: "2099-01-01T00:00:00.000Z" })}\n${check("2099-01-02T09:00:00.000Z")}`);
    put("limit", "one", "Rose boxes", `status: review\noutcome: limit\nlimit: ${JSON.stringify({ auto: true, resetAt: "2099-01-01T05:05:00.000Z" })}\n${check("2099-01-02T09:00:00.000Z")}`);
    put("miss", "one", "Tulips", `status: planning\n${check("2026-12-01T09:00:00.000Z", { missedAt: "2026-12-01T10:00:00.000Z" })}`);
    put("main", "one", "Spring shop", `status: in_progress\nmain: true\nplan: ${JSON.stringify({ state: "paused" })}\n`);
    put("task", "one", "Window", `status: review\ntool: true\npartOf: ${id("main")}\nparentId: ${id("main")}\n${check("2099-01-02T09:00:00.000Z")}`);
    put("idle", "one", "Bows", "status: backlog\n");
  });
}, 60_000);
afterAll(() => k?.stop(), 30_000);

test("open tickets of every board that come back by themselves are waiting, with their next check", async () => {
  const waiting = (await list()).filter((t) => t.state === "waiting" && !t.rests);
  expect(waiting.map((t) => [t.title, t.followUp.dueAt, t.followUp.wait?.kind ?? null]).sort()).toEqual([
    ["Domain", "2099-01-03T09:00:00.000Z", null], ["Oven page", "2099-01-01T09:00:00.000Z", "restart"], ["Ribbons", "2099-01-02T09:00:00.000Z", null],
  ]);
  expect(waiting.every((t) => t.label === null && t.ask === null && t.answer === null)).toBe(true);
  expect([await row(id("check")), await row(id("nap")), await row(id("miss"))].map((t) => [t.state, "followUp" in t])).toEqual([["check", false], ["snoozed", false], ["stuck", false]]);
  // At a usage limit it stays with the paused ones.
  expect(await row(id("limit"))).toMatchObject({ state: "waiting", rests: { auto: true } });
  for (const n of ["over", "main", "task", "idle"]) expect(await row(id(n)), n).toBeUndefined();
});

test("a ticket in Planning that waits for its check asks nothing, in the list, the Inbox and the chat's rows; without the check it does", async () => {
  const t = await planned("two", "Baker", [quietReply]);
  expect(await row(t)).toMatchObject({ state: "asks", label: "New reply" });
  await later("two", t);
  expect(await row(t)).toMatchObject({ state: "waiting", label: null, ask: null, answer: null, followUp: { dueAt: expect.any(String) } });
  expect(await inbox()).not.toContain(t);
  expect((await view(k.d, "two", t)).attention).toBeNull();
  expect((await k.d.api("DELETE", `${T("two")}/${t}/follow-up`)).status).toBeLessThan(300);
  expect(await row(t)).toMatchObject({ state: "asks", label: "New reply" });
}, 60_000);

test("a question asked before a check stays with its words until the user writes, or puts the ticket on Tracking only", async () => {
  const asksFirst: Step = { status: "done", summary: "x", text: `No answer yet.\n\n**${QUESTION}**` };
  const [t, u] = await Promise.all([planned("one", "Letter", [asksFirst, quietReply, quietReply, quietReply]), planned("one", "Parcel", [asksFirst, quietReply, quietReply])]);
  for (const x of [t, u]) await later("one", x);
  expect(await row(t)).toMatchObject({ state: "asks", ask: QUESTION });
  await checked("one", t, "letter");
  await checked("one", t, "letter");
  expect(await row(t)).toMatchObject({ state: "asks", ask: QUESTION, answer: { form: null, buttons: [] } });
  expect(await inbox()).toContain(t);
  const said = await asUser(k.d.url, "POST", `${T("one")}/${t}/chat`, { text: "No, wait" }, { headers: { "x-ckanban-source": "ui" } });
  expect(said.status, said.text).toBe(202);
  await until(async () => k.s.runs("letter").length === 4 && !(await view(k.d, "one", t)).running, 20_000, "the reply");
  await later("one", t);
  expect(await row(t)).toMatchObject({ state: "waiting", label: null });

  expect((await k.d.api("PATCH", `${T("one")}/${u}`, { tracking: true })).status).toBe(200);
  await checked("one", u, "parcel");
  // Woken, and nobody opened it since: it set the next check and asks nothing.
  const now = await view(k.d, "one", u);
  expect(now.tracking.wokeAt).toBeString();
  expect([now.attention, now.askedInWords ?? null]).toEqual([null, null]);
  expect(await row(u)).toMatchObject({ state: "waiting" });
}, 90_000);

test("an open form stays, whatever the check's reply says", async () => {
  const t = await planned("two", "Cake day", [form("Which colour?"), quietReply]);
  await asks(k, "two", t);
  await later("two", t);
  await checked("two", t, "cake-day");
  expect(await row(t)).toMatchObject({ state: "asks", label: "Answer 1 question", ask: "Which colour?" });
}, 60_000);

test("a check that ends with a question asks it, over the next check too, and the user's answer ends it", async () => {
  const t = await planned("two", "Bread size", [quietReply, { status: "questions", summary: "Size?", text: `They answered.\n\n**${QUESTION}**` }, quietReply, quietReply]);
  await later("two", t);
  await checked("two", t, "bread-size");
  expect(await row(t)).toMatchObject({ state: "asks", ask: QUESTION });
  await checked("two", t, "bread-size");
  expect(await row(t)).toMatchObject({ state: "asks", ask: QUESTION });
  expect((await asUser(k.d.url, "POST", `${T("two")}/${t}/chat`, { text: "Yes" }, { headers: { "x-ckanban-source": "ui" } })).status).toBe(202);
  await until(async () => k.s.runs("bread-size").length === 4 && !(await view(k.d, "two", t)).running, 20_000, "the reply");
  await later("two", t);
  expect(await row(t)).toMatchObject({ state: "waiting", label: null });
}, 90_000);

test("the teammate is told that it waits, not that its plan is ready", async () => {
  const t = await planned("one", "Sign", [quietReply]);
  const [made] = await k.say("Tell the sign", [{ method: "POST", path: `${T("one")}/${t}/chat`, body: { text: "Ask again" } }], defaultId);
  expect(made!.status).toBeLessThan(300);
  await until(async () => !(await view(k.d, "one", t)).running, 20_000, "the reply");
  await later("one", t);
  expect(await row(t)).toMatchObject({ state: "waiting" });
  await k.say("And now?");
  expect(k.news(t).filter((l) => l[0] === "asks")).toEqual([]);
}, 60_000);
