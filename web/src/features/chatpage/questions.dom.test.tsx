// A teammate's saved questions in the list beside the chat: where they stand and count, and every way to settle one.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { settled, until } from "../../lib/pageWait";

GlobalRegistrator.register({ url: "http://localhost:4000/#/~chat" });
afterAll(() => GlobalRegistrator.unregister());
Object.assign(globalThis, { EventSource: class { addEventListener() {} close() {} } });
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
const { createElement, useState } = await import("react");
const { createRoot } = await import("react-dom/client");
const { ChatPage } = await import("./ChatPage");
const { useChatPage } = await import("./useChatPage");
const { NO_PLACE } = await import("./place");
const { Toaster } = await import("../../components/toast");

const PIP = "a".repeat(32), MIRA = "b".repeat(32);
const at = new Date().toISOString();
const mate = (bot: string, label: string, main = false, homeBoard: object | null = null) => ({ bot, handle: label.toLowerCase(), label, does: "", main, running: false, last: null, fresh: 0, runsOn: null, homeBoard });
const question = (id: string, bot: string, title: string, more: object = {}) =>
  ({ id, bot, rev: 1, at, title, question: `${title}?`, choices: ["Yes, send it", "Don't send it"], background: "", reply: `${bot}-1-reply`, snoozedUntil: null, ...more });
const TARTS = question("q_tarts", PIP, "Reply to Nora", { background: "Hi Nora,\nyes, 40 lemon tarts." }), RIBBON = question("q_ribbon", MIRA, "Ribbon", { choices: [] });

let chats: any[], saved: any[], entries: any[], calls: { path: string; body: any }[], answers: Record<string, () => Response | Promise<Response>>, place: any;
const original = globalThis.fetch;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  localStorage.clear();
  chats = [mate(PIP, "Pip", true), mate(MIRA, "Mira")]; saved = [TARTS, RIBBON]; calls = []; answers = {};
  entries = [{ uuid: `${PIP}-1-user`, at, kind: "user", text: "Look through the mail" },
    { uuid: `${PIP}-1-reply`, at, kind: "reply", text: 'Shall I send it?\n<ckanban-replies>["Yes, send it"]</ckanban-replies>', tickets: [], saved: null }];
  globalThis.fetch = (async (path: string, init: RequestInit = {}) => {
    const { pathname } = new URL(path, location.href), how = init.method ?? "GET";
    if (how !== "GET") calls.push({ path: pathname.replace("/api/chat-page/", ""), body: JSON.parse(String(init.body ?? "{}")) });
    const [, id, what] = /^\/api\/chat-page\/questions\/(\w+)\/(\w+)$/.exec(pathname) ?? [];
    if (id) {
      if (answers[what]) return answers[what]();
      if (what === "place") return Response.json({ bot: saved.find((q) => q.id === id).bot, uuid: `${PIP}-1-reply`, before: "2" });
      if (what === "answer" || what === "dismiss") saved = saved.filter((q) => q.id !== id);
      if (what === "reopen") saved = [TARTS, RIBBON];
      if (what === "snooze") saved = saved.map((q) => (q.id === id ? { ...q, snoozedUntil: new Date(Date.now() + 86_400_000).toISOString() } : q));
      if (what === "unsnooze") saved = saved.map((q) => ({ ...q, snoozedUntil: null }));
    }
    if (pathname.startsWith("/api/chat-page/questions")) return Response.json({ questions: saved });
    if (pathname === "/api/chat-page/tickets") return Response.json({ tickets: [{ board: "shop", boardName: "Shop", id: "Hours", title: "Hours", state: "asks", status: "review", label: null, ask: null, who: PIP, at, by: PIP }] });
    if (pathname === "/api/chat-page") return Response.json({ on: true, home: "shop", homeName: "Shop", chats, fresh: 0 });
    if (/\/seen$/.test(pathname)) return Response.json({ ok: true });
    const bot = /^\/api\/chat-page\/chats\/(\w+)$/.exec(pathname)?.[1];
    if (bot) return Response.json({ bot, home: "shop", chat: { id: `home${bot}`, title: "", face: `teammate:${bot}`, updatedAt: at, createdAt: at, started: true, running: false }, entries: bot === PIP ? entries : [], older: null, tickets: {} });
    return new Promise(() => {});
  }) as unknown as typeof fetch;
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => {
  document.querySelectorAll<HTMLElement>(".toast [aria-label=Dismiss]").forEach((b) => b.click());
  root.unmount(); document.body.innerHTML = ""; globalThis.fetch = original;
});

const get = (s: string) => document.querySelector<HTMLElement>(s);
const titles = () => [...document.querySelectorAll(".chatp-title")].map((e) => e.textContent);
const needs = () => Number(get(".chatp-group.is-needs b")?.textContent ?? 0);
const mates = () => [...document.querySelectorAll(".chatp-mate i.needs")].map((e) => e.textContent);
const button = (words: string) => [...document.querySelectorAll<HTMLElement>("button")].find((b) => b.getAttribute("aria-label") === words || b.textContent!.trim() === words);
const click = async (words: string) => { const b = button(words); if (!b) throw new Error(`no button ${words}`); b.click(); await settled(); };
const type = async (words: string) => {
  const box = get(".chatp-question textarea") as HTMLTextAreaElement;
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, words);
  box.dispatchEvent(new Event("input", { bubbles: true }));
  await settled();
};
const send = async () => { get(".chatp-question .tk-reply button")!.click(); await settled(); };
const about = () => get(".chatp-about")!.textContent!.replace(/\s+/g, "");
const chips = () => document.querySelectorAll(".chatp-chat .quick-reply").length;
async function open(phone = false) {
  window.happyDOM.setInnerWidth(phone ? 390 : 1440);
  function Host() {
    const page = useChatPage();
    const [p, setPlace] = useState(phone ? { ...NO_PLACE, bot: PIP } : NO_PLACE);
    place = p;
    return createElement("div", null, createElement(ChatPage, { page, phone, web: false, onWeb: () => {}, covered: false, place: p, onPlace: setPlace, onOpenTicket: () => {}, onOpenTeammate: () => {} }), createElement(Toaster));
  }
  root.render(createElement(Host));
  await until(() => get(phone ? ".chat-jump .waiting-btn" : '[data-ticket^="question:"]'), 5000);
  await settled();
}

test("questions stand before the tickets, say whose chat they are in, and count; a tapped choice goes to that question", async () => {
  await open();
  expect([titles(), needs(), mates()]).toEqual([["Reply to Nora", "Ribbon", "Hours"], 3, ["2 need you", "Needs you"]]);
  expect(get(".chatp-meta")!.textContent).toBe("Question in Pip's chat");
  // On the page once: the chat's own suggestion steps aside while the row is open.
  await until(() => chips() === 1);
  await click("Answer: Reply to Nora");
  expect([chips(), about()]).toEqual([0, "HiNora,yes,40lemontarts."]);
  await click("Close: Reply to Nora");
  expect(chips()).toBe(1);
  await click("Answer: Reply to Nora");
  const yes = get(".chatp-question .quick-reply")!;
  yes.click(); yes.click();
  await until(() => titles().length === 2);
  expect(calls).toEqual([{ path: "questions/q_tarts/answer", body: { text: "Yes, send it", typed: false, rev: 1, requestId: expect.any(String) } }]);
  expect([needs(), mates()]).toEqual([2, ["Needs you", "Needs you"]]);
});

test("a later reply that offers the choices again: they step aside too, its other answers stay", async () => {
  entries.push({ uuid: `${PIP}-2-user`, at, kind: "user", text: "what's pending?" }, { uuid: `${PIP}-2-reply`, at, kind: "reply", text: 'Only that.\n<ckanban-replies>["Yes, send it", "Something else"]</ckanban-replies>', tickets: [], saved: null });
  await open();
  await until(() => chips() === 2);
  await click("Answer: Reply to Nora");
  expect([...document.querySelectorAll(".chatp-chat .quick-reply")].map((e) => e.textContent)).toEqual(["Something else"]);
});

test("typed words stay when sending fails, and go again as the same message; a changed question is shown first", async () => {
  await open();
  await click("Answer: Reply to Nora");
  await type("Yes, but at 10:00");
  answers.answer = () => Promise.reject(new TypeError("Failed to fetch"));
  await send();
  await until(() => get(".tk-answer-error"));
  const box = () => (get(".chatp-question textarea") as HTMLTextAreaElement).value;
  expect([get(".tk-answer-error")!.textContent, box(), titles()[0]]).toEqual(["This may not have been sent. You can send it again: it won't go in twice.", "Yes, but at 10:00", "Reply to Nora"]);
  answers.answer = () => { saved = [{ ...TARTS, rev: 2, background: "Hi Nora,\nyes, 50 lemon tarts." }, RIBBON]; return Response.json({ error: "This question has changed since." }, { status: 409 }); };
  await send();
  await until(() => get(".chatp-about")!.textContent!.includes("50"));
  // The new draft is read first, also by Enter and the choices; then the words go for that one.
  const off = () => [...document.querySelectorAll<HTMLButtonElement>(".chatp-question :is(.quick-reply, [type=submit])")].every((b) => b.disabled);
  expect([get(".chatp-question-changed span")!.textContent, get(".tk-answer-error"), off(), box()]).toEqual(["Pip changed this question. Read it again before you answer.", null, true, "Yes, but at 10:00"]);
  delete answers.answer;
  await click("I’ve read it");
  expect([get(".chatp-question-changed"), off()]).toEqual([null, false]);
  await send();
  await until(() => titles()[0] === "Ribbon");
  const [a, b, c] = calls.map((x) => x.body);
  expect([a.typed, a.rev, b.requestId === a.requestId, c.rev, c.requestId === a.requestId]).toEqual([true, 1, true, 2, false]);
});

test("closed meanwhile: the row goes, and the words can still be copied", async () => {
  await open();
  await click("Answer: Reply to Nora");
  await type("Yes, but at 10:00");
  answers.answer = () => { saved = [RIBBON]; return Response.json({ error: "This question was answered or closed already. Your answer was not sent." }, { status: 409 }); };
  await send();
  await until(() => titles()[0] === "Ribbon" && get(".toast"));
  expect([get(".toast")!.textContent!.includes("Your answer was not sent."), get(".toast button")!.textContent!.startsWith("Copy your answer")]).toEqual([true, true]);
});

test("snooze, unsnooze and dismiss with Undo; when the board refuses, the row is back and a message says so", async () => {
  await open();
  const press = async (key: string) => { get('[data-ticket="question:q_tarts"]')!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })); await settled(); };
  get('[data-ticket="question:q_tarts"]')!.focus();
  await press("s");
  await until(() => titles()[0] === "Ribbon" && calls.length === 1);
  expect([needs(), mates(), calls[0]]).toEqual([2, ["Needs you", "Needs you"], { path: "questions/q_tarts/snooze", body: {} }]);
  await until(() => button("Snoozed 1"));
  await click("Snoozed 1");
  await new Promise((r) => setTimeout(r, 500));
  await click("Unsnooze: Reply to Nora");
  await until(() => titles()[0] === "Reply to Nora" && needs() === 3);
  await new Promise((r) => setTimeout(r, 500));
  await click("Answer: Ribbon");
  await click("Dismiss");
  await until(() => titles().length === 2 && document.querySelectorAll(".toast").length === 2);
  [...document.querySelectorAll<HTMLElement>(".toast")].find((t) => t.textContent!.includes("Dismissed"))!.querySelector("button")!.click();
  await until(() => titles().length === 3);
  await new Promise((r) => setTimeout(r, 500));
  answers.dismiss = () => Response.json({ error: "no" }, { status: 500 });
  await click("Answer: Reply to Nora");
  document.querySelector<HTMLElement>(".chatp-question-foot button:last-child")!.click();
  await until(() => [...document.querySelectorAll(".toast")].some((t) => t.textContent!.includes("Couldn't dismiss Reply to Nora: no")));
  expect([titles(), needs()]).toEqual([["Reply to Nora", "Ribbon", "Hours"], 3]);
});

test("a teammate with a home board has its own questions; the line counts the others'", async () => {
  chats = [mate(PIP, "Pip", true, { slug: "shop", name: "Shop" }), mate(MIRA, "Mira")];
  await open();
  expect([titles(), needs(), get(".chatp-other-boards")!.textContent]).toEqual([["Reply to Nora", "Hours"], 2, "1 more on other boards needs you"]);
});

test("on a phone the button counts them, and Show in chat closes the sheet and marks the message", async () => {
  await open(true);
  expect(get(".chat-jump .waiting-btn")!.textContent).toContain("3 need you");
  get(".chat-jump .waiting-btn")!.click();
  await until(() => titles().length === 3);
  await click("Answer: Reply to Nora");
  await click("Show in Pip's chat");
  await until(() => !get(".chatp-sheet") && get(".chatp-hit"));
  expect([place.bot, get(".chatp-hit")!.textContent!.includes("Shall I send it?"), !!get(".chatp-chat textarea")]).toEqual([PIP, true, true]);
});
