/** A ticket on Tracking only is quiet while it asks nothing; what it asks shows everywhere until the user answers (contracts/api.md, `tracking`). */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { until } from "./daemon";
import { type Kit, start, T } from "./others-chat";
import { type Step, view } from "./runs";
import { asUser } from "./user-browser";

const BOARD = "one";
const quiet: Step = { status: "done", summary: "Noted.", text: "I wrote the new price down." };
const QUESTION = "Shall I order the shelves too?";
const asks: Step = { status: "questions", summary: "Shelves?", text: `The shop answered.\n\n**${QUESTION}**` };
let k: Kit;

const ticket = (id: string) => view(k.d, BOARD, id);
const row = async (id: string) => (await asUser(k.d.url, "GET", "/api/chat-page/tickets?since=2026-12-02T00:00:00.000Z")).data.tickets.find((x: any) => x.id === id);
const inbox = async (id: string) => (await k.d.api("GET", "/api/inbox")).data.some((r: any) => r.id === id);
const patch = async (id: string, body: object) => expect((await asUser(k.d.url, "PATCH", `${T(BOARD)}/${id}`, body)).status).toBe(200);
/** The user writes, and the reply ends. */
async function say(id: string, name: string, text: string) {
  const n = k.s.runs(name).length;
  const r = await asUser(k.d.url, "POST", `${T(BOARD)}/${id}/chat`, { text }, { headers: { "x-ckanban-source": "ui" } });
  expect(r.status, r.text).toBe(202);
  await until(async () => k.s.runs(name).length > n && !(await ticket(id)).running, 45_000, `the reply to ${text}`);
}
async function made(title: string, steps: Step[]) {
  const id = await k.make(BOARD, title, steps);
  await until(async () => { const t = await ticket(id); return t.status === "review" && !t.running; }, 45_000, title);
  return id;
}

beforeAll(async () => { k = await start("tracking-asks", () => {}); }, 60_000);
afterAll(() => k?.stop(), 30_000);

test("a question shows on a tracked ticket until it is answered, then the ticket is quiet again and still tracked", async () => {
  const id = await made("Kitchen", [quiet, quiet, asks, quiet]);
  await patch(id, { tracking: true });
  // An edit and a reply without a question.
  await patch(id, { title: "Kitchen, new price" });
  await say(id, "kitchen", "The price is 400 now");
  expect((await ticket(id)).attention).toBeNull();
  expect(await row(id)).toBeUndefined();

  await say(id, "kitchen", "They answered");
  expect((await ticket(id)).attention).toMatchObject({ kind: "questions", label: "Needs your answer" });
  expect(await row(id)).toMatchObject({ state: "asks", ask: QUESTION });
  expect(await inbox(id)).toBe(true);
  // Opening it answers nothing.
  expect((await asUser(k.d.url, "POST", `${T(BOARD)}/${id}/seen`, {})).status).toBe(200);
  expect(await inbox(id)).toBe(true);

  await say(id, "kitchen", "No, thanks");
  const after = await ticket(id);
  expect([after.attention, after.tracking.on]).toEqual([null, true]);
  expect(await inbox(id)).toBe(false);
}, 180_000);

test("the user lets an open question go with Tracking only; an AI that turns it on can't", async () => {
  const [mine, its] = await Promise.all([made("Garden", [asks]), made("Fence", [asks])]);
  await patch(mine, { tracking: true });
  expect((await ticket(mine)).attention).toBeNull();
  expect(await inbox(mine)).toBe(false);

  const [r] = await k.say("Track the fence", [{ method: "PATCH", path: `${T(BOARD)}/${its}`, body: { tracking: true } }]);
  expect(r!.status).toBe(200);
  expect((await ticket(its)).tracking).toMatchObject({ on: true, by: "run" });
  expect(await inbox(its)).toBe(true);
  // The user picks Tracking only on that question: now it is let go.
  await patch(its, { tracking: true });
  expect((await ticket(its)).tracking.by ?? null).toBeNull();
  expect(await inbox(its)).toBe(false);
}, 180_000);
