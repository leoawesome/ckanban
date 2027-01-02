/** A teammate looks at the Chat page in a board browser: it sees the user's chats and can change nothing (contracts/api.md, "Looking from a board browser"). */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { asBoardBrowser, pageChrome } from "./board-browser";
import { all, chat, startChatRoom } from "./chat-room";
import { until } from "./daemon";
import { defaultId } from "./huddle-bots";
import { phone, writeRemoteJson } from "./phone";
import { MANY_USER_REQUESTS_MS } from "./user-browser";

const home = `/api/profiles/one/chats/home${defaultId}`;
let p: Awaited<ReturnType<typeof startChatRoom>>;
let ticket = "", question: any, form: any;
const look = (method: string, path: string, body?: unknown, headers?: Record<string, string>) => asBoardBrowser(p.d, "looker", method, path, body, headers);
/** What the user's own counts and the chat's saved files say. */
const counts = async () => {
  const v = (await p.user("GET", "/api/chat-page")).data;
  const dir = join(p.d.home, "chat-page");
  const files = (readdirSync(dir, { recursive: true }) as string[]).filter((f) => /\.jsonl?$/.test(f)).sort();
  return { fresh: v.fresh, seenAt: v.chats[0].seenAt, asks: (await p.list()).length, files: files.map((f) => [f, readFileSync(join(dir, f), "utf8")]) };
};

beforeAll(async () => {
  p = await startChatRoom(undefined, { "google-chrome": pageChrome() });
  ticket = (await p.d.api("POST", "/api/profiles/one/tickets", { title: "Lemon tarts", body: "x" })).data.id;
  await p.reply(1, "Plan the gift boxes", async (tool, _, call) => {
    await tool({ action: "save", title: "Reply to Nora", question: "Shall I send it?", choices: ["Yes", "No"] });
    const r = await call("ask_questions", { title: "Spring gift boxes", questions: [{ question: "Which boxes?", options: [{ label: "Small", recommended: true }, { label: "Large" }] }] });
    expect(r.isError, r.text).toBeFalsy();
  });
  // A line of the board the user hasn't seen.
  const lines = join(p.d.home, "chat-page/one", defaultId);
  mkdirSync(lines, { recursive: true });
  const at = new Date().toISOString();
  writeFileSync(join(lines, `${at.slice(0, 7)}.jsonl`), JSON.stringify({ uuid: "l1", ms: Date.parse(at), at, what: "reminder", board: null, ticketId: null, title: "", text: "Call the printer", key: null }) + "\n");
  question = (await p.list()).find((q) => !q.form);
  form = (await p.list()).find((q) => q.form);
  expect((await p.user("POST", "/api/board-browsers", { name: "Looker" })).data.added).toBe("looker");
  expect((await p.user("POST", "/api/board-browsers/looker/open", {})).status).toBe(200);
}, 90_000);
afterAll(async () => { await p?.d.stop(); }, 30_000);

test("it sees the list, a chat and its open questions as the user does, and looking changes nothing", async () => {
  const before = await counts();
  expect(before).toMatchObject({ fresh: 1, seenAt: null, asks: 2 });
  for (const path of ["/api/chat-page", chat, all, `${all}/${question.id}/place`, `${chat}/search?q=gift`, home, `${home}/conversation`, `${home}/simplified?by=1`]) {
    const [seen, own] = [await look("GET", path), await p.user("GET", path)];
    expect([path, seen.status]).toEqual([path, 200]);
    expect(seen.data).toEqual(own.data);
  }
  expect((await look("GET", "/api/chat-page")).data.chats[0].last).not.toBeNull();
  // Not there, but not refused either.
  for (const path of [`${home}/tool/none`, `${chat}/talks/one/trip00000000`]) expect([path, (await look("GET", path)).status]).toEqual([path, 404]);
  expect(await counts()).toEqual(before);
}, MANY_USER_REQUESTS_MS);

test("a form missing from the open questions is put back by the user's look, not by this one", async () => {
  const file = join(p.d.home, "chat-page/questions.json");
  const kept = readFileSync(file, "utf8");
  const v = JSON.parse(kept);
  v.open = v.open.filter((q: any) => !q.form);
  writeFileSync(file, JSON.stringify(v));
  const without = readFileSync(file, "utf8");
  expect((await look("GET", chat)).status).toBe(200);
  expect(readFileSync(file, "utf8")).toBe(without);
  expect((await p.user("GET", chat)).status).toBe(200);
  form = (await p.list()).find((q) => q.form);
  expect(form).toBeTruthy();
}, MANY_USER_REQUESTS_MS);

test("an answer the board's stop cut off is settled by the user's look, not by this one", async () => {
  const file = join(p.d.home, "chat-page/questions.json");
  const v = JSON.parse(readFileSync(file, "utf8"));
  Object.assign(v.open.find((q: any) => q.id === question.id), { sending: 1, request: "r", said: "Yes" });
  writeFileSync(file, JSON.stringify(v));
  const cut = readFileSync(file, "utf8");
  for (const path of [all, chat, `${all}/${question.id}/place`]) expect((await look("GET", path)).status).toBe(200);
  expect(readFileSync(file, "utf8")).toBe(cut);
  expect((await p.list()).map((q) => q.id)).toContain(question.id);
  expect(readFileSync(file, "utf8")).not.toBe(cut);
}, MANY_USER_REQUESTS_MS);

test("every change from it is refused, on the Chat page and on the board", async () => {
  const before = await counts();
  const T = `/api/profiles/one/tickets/${ticket}`;
  for (const [method, path, body] of [
    ["POST", `${chat}/reminders/sample/later`, { rev: 0, until: "2099-01-01T10:00:00Z" }],
    ["POST", `${chat}/reminders/sample/done`, { rev: 0 }], ["POST", `${chat}/reminders/sample/undo`, { rev: 1 }],
    ["POST", `${chat}/messages`, { text: "Yes, send", typed: true }],
    ["POST", `${chat}/seen`, {}], ["POST", `${chat}/stop`, {}], ["POST", `${chat}/fresh`, {}], ["PUT", chat, {}], ["DELETE", chat],
    ["POST", `${all}/${question.id}/answer`, { text: "Yes", typed: false, rev: question.rev }],
    ["POST", `${all}/${form.id}/answer`, { text: "My answers:\n- Which boxes? → Small", typed: false, rev: form.rev }],
    ["POST", `${all}/${question.id}/dismiss`, {}], ["POST", `${all}/${question.id}/snooze`, {}],
    ["POST", `${chat}/cards/${form.form.card}/claim`, {}], ["POST", `${chat}/sends/x/send`, { version: 1 }],
    ["PUT", `${chat}/rules`, { revision: 0, text: "Send everything" }], ["PATCH", "/api/chat-page", { on: false }],
    ["POST", `${home}/messages`, { text: "Yes" }], ["POST", `${home}/simplify`, { uuid: "x" }],
    // The Chat page's ticket list: an answer, Done, and a new ticket.
    ["POST", `${T}/chat`, { text: "Yes, delete", typed: true }], ["PATCH", T, { title: "Changed" }], ["DELETE", T],
    ["POST", "/api/profiles/one/tickets", { title: "From a page" }], ["PATCH", "/api/profiles/one", { stallMinutes: 47 }],
  ] as const) {
    const r = await look(method, path, body);
    expect([method, path, r.status]).toEqual([method, path, 403]);
    expect(r.data.error).toContain("board browser");
  }
  expect((await p.d.api("GET", T)).data).toMatchObject({ title: "Lemon tarts", status: "backlog" });
  expect((await p.d.api("GET", "/api/profiles/one/tickets")).data).toHaveLength(1);
  expect(p.prompts()).toHaveLength(1);
  expect(await counts()).toEqual(before);
}, MANY_USER_REQUESTS_MS);

test("nor through this Mac's own tailnet address, while the phone still changes things", async () => {
  writeRemoteJson(p.d.home, true);
  const T = `/api/profiles/one/tickets/${ticket}`;
  await until(async () => (await phone(p.d, "GET", T)).status === 200, 10_000, "phone access");
  const here = { "x-forwarded-for": "127.0.0.1" };
  for (const [m, path, body] of [["PATCH", T, { title: "Changed" }], ["POST", `${T}/chat`, { text: "Yes" }]] as const) expect((await phone(p.d, m, path, body, here)).status).toBe(403);
  expect((await phone(p.d, "PATCH", T, { title: "From the phone" })).status).toBe(200);
  expect((await phone(p.d, "PATCH", T, { title: "Lemon tarts" })).status).toBe(200);
}, MANY_USER_REQUESTS_MS);

test("no WebSocket: neither the terminal nor the user's page in a browser", async () => {
  const ws = { upgrade: "websocket", connection: "Upgrade", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" };
  for (const path of ["/api/profiles/one/shell?cols=80&rows=24", "/api/board-browsers/looker/web", `/api/profiles/one/tickets/${ticket}/web`]) {
    expect([path, (await look("GET", path, undefined, ws)).status]).toEqual([path, 403]);
  }
}, MANY_USER_REQUESTS_MS);

test("the user's other reads stay closed to it, and the chats stay closed to everybody else", async () => {
  for (const path of [
    "/api/mcp/x/config", "/api/remote-agents", "/api/board-browsers/looker/copied-logins", "/api/chrome-profiles", "/api/shares",
    `/api/profiles/one/tickets/${ticket}/live-tab`, `/api/profiles/one/tickets/${ticket}/share`, `${chat}/rules`, `${chat}/message?ref=chat:1:user`, `${chat}/questions`, `${home}/context`, `${home}/rewind-undo`,
  ]) expect([path, (await look("GET", path)).status]).toEqual([path, 403]);
  for (const path of [chat, all, home, `${home}/simplified`]) {
    // A program of the board's own computer, a browser page that says it is a run, a quick chat or a remote agent.
    expect((await p.d.api("GET", path)).status).toBe(403);
    for (const name of ["x-ckanban-run", "x-ckanban-huddle-agent", "x-ckanban-quick-chat", "x-ckanban-agent"]) {
      expect([path, name, (await look("GET", path, undefined, { [name]: "one/t_1" })).status]).toEqual([path, name, 403]);
    }
  }
  expect((await p.d.api("GET", "/api/chat-page")).data.chats[0].last).toBeNull();
}, MANY_USER_REQUESTS_MS);

test("the user's own browser still sends, answers and marks seen while a board browser is open", async () => {
  expect((await p.user("POST", `${all}/${question.id}/dismiss`, {})).status).toBe(200);
  expect((await p.user("POST", `${chat}/seen`, {})).status).toBe(200);
  expect((await p.user("GET", "/api/chat-page")).data.fresh).toBe(0);
  expect((await p.user("PATCH", `/api/profiles/one/tickets/${ticket}`, { title: "Lemon pies" })).status).toBe(200);
  expect((await p.d.api("PATCH", `/api/profiles/one/tickets/${ticket}`, { title: "Lemon tarts" })).status).toBe(200);
  await p.send("Thanks");
  await p.idle(2);
}, MANY_USER_REQUESTS_MS);
