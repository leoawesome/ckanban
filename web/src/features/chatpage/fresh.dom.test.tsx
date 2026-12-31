// `/clear` on the Chat page, its columns' edges, the folded news and the marks.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { settled, until } from "../../lib/pageWait";

GlobalRegistrator.register({ url: "http://localhost:4000/#/~chat" });
afterAll(() => GlobalRegistrator.unregister());
let source: any;
Object.assign(globalThis, { EventSource: class { constructor() { source = this; } addEventListener() {} close() {} } });
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
const { createElement, useState } = await import("react");
const { createRoot } = await import("react-dom/client");
const { ChatPage } = await import("./ChatPage");
const { useChatPage } = await import("./useChatPage");
const { Toaster } = await import("../../components/toast");
const { NO_PLACE } = await import("./place");

const PIP = "a".repeat(32);
const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
const said = (uuid: string, text: string, min: number, more: object = {}) => ({ uuid, at: ago(min), kind: "user", text, ...more });
const reply = (uuid: string, text: string, min: number, more: object = {}) => ({ uuid, at: ago(min), kind: "reply", text, tickets: [], saved: null, ...more });
const news = (id: string, min: number, what = "done") => ({ uuid: `n-${id}`, at: ago(min), kind: "news", what, board: "shop", ticketId: id, title: id, text: "" });
const line = (id: string, min: number, undo = false, more: object = {}) => ({ uuid: `fresh-${id}`, at: ago(min), kind: "fresh", id, undo, ...more });
const ticket = (id: string, state: string, more: object = {}) => ({ board: "shop", boardName: "Flower shop", id, title: id, state, status: "review", label: null, ask: null, who: PIP, at: ago(5), by: PIP, ...more });
const form = (id: string) => ticket(id, "asks", { ask: "Which one?", answer: { ticketId: id, id: "q1", form: { key: "f1", questions: [{ question: "Which one?", options: [{ label: "Pink" }, { label: "Red" }], multiSelect: false }] } } });

let entries: any[], tickets: any[], older: string | null, live: any;
let calls: { how: string; path: string; body: any }[];
let answers: Record<string, () => Response>;
let root: ReturnType<typeof createRoot>;
let place: any, setPlace: (p: any) => void;
const original = globalThis.fetch;
beforeEach(() => {
  localStorage.clear();
  window.happyDOM.setInnerWidth(1440);
  entries = []; tickets = []; older = null; calls = []; answers = {};
  live = { id: `home${PIP}`, title: "Pip", updatedAt: ago(1), createdAt: ago(9), started: true, running: false };
  globalThis.fetch = (async (path: string, init: RequestInit = {}) => {
    const url = new URL(path, location.href), how = init.method ?? "GET";
    calls.push({ how, path: url.pathname, body: init.body ? JSON.parse(String(init.body)) : null });
    const own = answers[`${how} ${url.pathname.split("/").slice(5).join("/")}`];
    if (own) return own();
    if (url.pathname === "/api/chat-page/tickets") return Response.json({ tickets: [] });
    if (url.pathname === "/api/chat-page") return Response.json({ on: true, home: "shop", homeName: "Flower shop", fresh: 0,
      chats: [{ bot: PIP, handle: "pip", label: "Pip", does: "", main: true, running: false, last: null, fresh: 0, runsOn: { ai: "claude", aiName: "Claude", model: "opus", effort: null, modelLabel: "Claude Opus 5.6" } }] });
    if (/\/seen$/.test(url.pathname)) return Response.json({ ok: true });
    if (/\/chats\/\w+$/.test(url.pathname)) {
      const last = entries.findLast((e) => e.kind === "fresh" && !e.queued);
      return Response.json({ bot: PIP, home: "shop", chat: live, entries, older, tickets: Object.fromEntries(tickets.map((t) => [`${t.board}/${t.id}`, t])), trips: [], line: last ? { id: last.id, at: last.at, undo: last.undo } : null });
    }
    return new Promise(() => {});
  }) as unknown as typeof fetch;
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => {
  document.querySelectorAll<HTMLElement>(".toast [aria-label=Dismiss]").forEach((b) => b.click());
  root.unmount(); document.body.innerHTML = ""; globalThis.fetch = original;
});

async function open(phone = false) {
  if (phone) window.happyDOM.setInnerWidth(390);
  function Host() {
    const page = useChatPage();
    const [p, set] = useState(NO_PLACE);
    place = p; setPlace = set;
    return createElement(ChatPage, { page, phone, covered: false, place: p, onPlace: set, onOpenTicket: () => {}, onOpenTeammate: () => {}, web: false, onCloseWeb: () => {} } as any);
  }
  root.render([createElement(Host, { key: 1 }), createElement(Toaster, { key: 2 })]);
  await until(() => document.querySelector(".chatp textarea"), 5000);
  await until(() => calls.some((c) => /\/chats\/\w+$/.test(c.path)));
  await settled();
}
const text = () => document.querySelector(".chat-log")!.textContent!;
const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>("button, [role=menuitem]")].find((b) => (b.getAttribute("aria-label") ?? b.textContent)!.trim() === label)!;
const box = () => document.querySelector<HTMLTextAreaElement>(".chat-composer textarea")!;
const pick = () => document.querySelector<HTMLElement>(".chatp-pick [role=option]");
const type = async (words: string) => {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box(), words);
  box().dispatchEvent(new Event("input", { bubbles: true }));
  await settled();
};
const key = async (el: Element, k: string, more: object = {}) => { el.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...more })); await settled(); };
const posts = (end: string) => calls.filter((c) => c.how === "POST" && c.path.endsWith(end)).map((c) => c.body);
const changed = async () => { source.onmessage({ data: JSON.stringify({ type: "chatpage.updated", bot: PIP }) }); await settled(700); };
/** The board takes the fresh start. */
const takes = () => { answers["POST fresh"] = () => { entries = [...entries, line("one", 0, true)]; return Response.json({ done: "now", id: "one" }); }; };

test("a / offers /clear with what it does; Enter runs it at once, and it goes as no message", async () => {
  entries = [said("u", "Roses?", 9), reply("r", "Three boxes.", 8)];
  takes();
  await open();
  expect(pick()).toBeNull();
  await type("/");
  expect(pick()!.textContent).toBe("/clearStart fresh. Older messages stay, and Pip can still look them up.");
  expect(box().getAttribute("aria-expanded")).toBe("true");
  await type("/cl");
  await key(box(), "Enter");
  await until(() => text().includes("Fresh start"));
  expect([posts("/fresh"), posts("/messages"), box().value]).toEqual([[{}], [], ""]);
  expect(text()).toContain("Pip starts anew. It still has its instructions, what you told it to keep, and its open tickets.");
  expect(text()).toContain("What's next?");
  expect(text()).not.toContain("Three boxes.");
});

test("Esc closes the choice for this /, other words never open it, and a click runs it", async () => {
  entries = [said("u", "Roses?", 9)];
  takes();
  await open();
  await type("/c");
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  await settled();
  expect(pick()).toBeNull();
  await type("/cat");
  expect(pick()).toBeNull();
  await type("a /c");
  expect(pick()).toBeNull();
  await type("/clear");
  pick()!.click();
  await until(() => posts("/fresh").length === 1);
});

test("Start fresh in the ⋯ menu keeps what is typed; nothing to clear says so", async () => {
  answers["POST fresh"] = () => Response.json({ done: "nothing" });
  await open();
  await type("Half a thought");
  button("More for Pip").click(); await settled();
  [...document.querySelectorAll<HTMLElement>("[role=menuitem]")].find((e) => e.textContent!.startsWith("Start fresh"))!.click();
  await until(() => document.body.textContent!.includes("There is nothing to clear yet."));
  expect([box().value, text().includes("Fresh start")]).toEqual(["Half a thought", false]);
});

test("earlier messages show and hide; each fresh start keeps its line, and only then older pages load", async () => {
  entries = [said("u1", "Roses?", 90), line("one", 80), said("u2", "Tulips?", 70), line("two", 60), said("u3", "Lilies?", 2)];
  older = "x";
  await open();
  await until(() => text().includes("Lilies?"));
  await settled(50);
  const reads = () => calls.filter((c) => /\/chats\/\w+$/.test(c.path)).length;
  const toTop = async () => { document.querySelector(".chat-log")!.dispatchEvent(new Event("scroll")); await settled(50); };
  const before = reads();
  await toTop();
  expect(reads()).toBe(before);
  expect([text().includes("Roses?"), text().includes("Tulips?"), document.querySelectorAll(".chatp-line-fresh").length]).toEqual([false, false, 1]);
  button("Show earlier messages").click();
  await until(() => text().includes("Roses?") && text().includes("Tulips?"));
  expect(document.querySelectorAll(".chatp-line-fresh")).toHaveLength(2);
  expect(document.querySelectorAll(".chatp-line-fresh .link-btn")).toHaveLength(1);
  await toTop();
  expect(reads()).toBe(before + 1);
  button("Hide earlier messages").click();
  await until(() => !text().includes("Roses?"));
  expect(text()).toContain("Lilies?");
});

test("Undo stands until the next message; it brings the messages back, and once too late the board's sentence shows", async () => {
  entries = [said("u", "Roses?", 9), line("one", 5, true)];
  await open();
  await until(() => button("Undo"));
  answers["POST fresh/undo"] = () => Response.json({ error: "A message was sent since, so this can't be undone." }, { status: 409 });
  button("Undo").click();
  await until(() => document.body.textContent!.includes("A message was sent since"));
  answers["POST fresh/undo"] = () => { entries = entries.slice(0, 1); return Response.json({ done: "now" }); };
  await until(() => !button("Undo").disabled);
  button("Undo").click();
  await until(() => text().includes("Roses?"));
  expect([posts("/fresh/undo"), text().includes("Fresh start"), !!button("Undo")]).toEqual([[{ id: "one" }, { id: "one" }], false, false]);
  // Another window: the user wrote, so there is nothing to take back.
  entries = [...entries, line("two", 1, false), said("u2", "Tulips?", 0)];
  await changed();
  await until(() => text().includes("Tulips?"));
  expect(button("Undo")).toBeUndefined();
});

test("while a reply is being written the fresh start waits, and the chat stays as it is", async () => {
  entries = [said("u", "Roses?", 1), line("one", 0, false, { queued: true }), said("u2", "Tulips?", 0, { queued: true })];
  live.running = true;
  await open();
  await until(() => text().includes("Fresh start · comes after this reply"));
  expect(text()).toContain("Roses?");
  expect(button("Undo")).toBeUndefined();
});

test("an alert about a question behind the line shows the earlier messages with that question", async () => {
  entries = [news("Rose", 20, "asks"), line("one", 5)];
  tickets = [form("Rose")];
  await open();
  await until(() => text().includes("What's next?"));
  expect(document.querySelector(".tk")).toBeNull();
  setPlace({ ...place, asks: { board: "shop", id: "Rose" } });
  await until(() => document.querySelector('.tk[data-tk="shop/Rose"] .qcard'));
  expect(place.asks).toBeUndefined();
});

test("news in a row folds into one line with the newest; what needs the user stays out with its form, and one alone isn't folded", async () => {
  entries = [news("Sign", 9), news("Rose", 8, "asks"), news("Menu", 7, "ready")];
  tickets = [ticket("Sign", "done"), form("Rose"), ticket("Menu", "check")];
  await open();
  const fold = await until(() => document.querySelector<HTMLElement>(".chatp-news"));
  expect([fold.textContent, fold.getAttribute("aria-expanded")]).toEqual(["2 updatesMenu: ready to check", "false"]);
  expect([...document.querySelectorAll(".chat-log .tk")].map((e) => e.getAttribute("data-tk"))).toEqual(["shop/Rose"]);
  expect(document.querySelector(".chat-log .qcard")).toBeTruthy();
  fold.click();
  await until(() => document.querySelectorAll(".chat-log .tk").length === 3);
  expect(button("Mark done: Menu")).toBeTruthy();
  tickets = [ticket("Sign", "done"), form("Rose"), form("Menu")];
  await changed();
  await until(() => !document.querySelector(".chatp-news"));
  expect(document.querySelectorAll(".chat-log .tk")).toHaveLength(3);
});

const edges = () => [...document.querySelectorAll<HTMLElement>(".chatp-edge")];
const widths = () => ["--chatp-l", "--chatp-r"].map((v) => document.documentElement.style.getPropertyValue(v));
async function drag(edge: HTMLElement, to: number, end = "pointerup") {
  edge.setPointerCapture = () => {};
  const at = (t: string, x: number) => edge.dispatchEvent(new PointerEvent(t, { bubbles: true, cancelable: true, clientX: x, pointerId: 1 }));
  at("pointerdown", 0); await settled();
  at("pointermove", to); await settled();
  if (end === "blur") window.dispatchEvent(new Event("blur")); else at(end, to);
  await settled();
}

test("the side columns: arrow keys, Shift, a drag and a double click; the widths hold after a reload", async () => {
  await open();
  expect(widths()).toEqual(["300px", "380px"]);
  expect(edges().map((e) => [e.getAttribute("role"), e.getAttribute("aria-label")])).toEqual([["separator", "Width of the teammates"], ["separator", "Width of the tickets"]]);
  await key(edges()[0], "ArrowRight");
  await key(edges()[1], "ArrowLeft", { shiftKey: true });
  // The chat keeps 600px beside the 56px icon column: 1440 - 56 - 340 - 600.
  expect(widths()).toEqual(["340px", "444px"]);
  await drag(edges()[0], 260);
  expect(widths()).toEqual(["260px", "444px"]);
  // The window loses the keyboard in the middle of a drag: as it was, and nothing sticks.
  await drag(edges()[0], 300, "blur");
  edges()[0].dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: 320, pointerId: 1 })); await settled();
  expect([widths(), !!document.querySelector(".dragging")]).toEqual([["260px", "444px"], false]);
  root.unmount(); document.body.innerHTML = "";
  expect(widths()).toEqual(["", ""]);
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await open();
  expect(widths()).toEqual(["260px", "444px"]);
  edges()[1].dispatchEvent(new MouseEvent("dblclick", { bubbles: true })); await settled();
  expect([widths(), localStorage.getItem("ckanban.chatpage.widths")]).toEqual([["260px", "380px"], '{"mates":260}']);
});

test("a narrow window drags the one side that shows, a phone none", async () => {
  window.happyDOM.setInnerWidth(1100);
  await open();
  expect(edges().map((e) => e.getAttribute("aria-label"))).toEqual(["Width of the tickets"]);
  root.unmount(); document.body.innerHTML = "";
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await open(true);
  expect(edges()).toEqual([]);
});

test("marks jump to the user's messages: at most 20, none in a narrow chat, with one message or on a phone", async () => {
  entries = Array.from({ length: 23 }, (_, i) => said(`u${i}`, `Question ${i}`, 60 - i));
  await open();
  const log = document.querySelector<HTMLElement>(".chat-log")!;
  const marks = () => [...document.querySelectorAll<HTMLElement>(".chatp-marks button")];
  await until(() => text().includes("Question 22"));
  expect(marks()).toEqual([]);
  Object.defineProperty(log, "clientWidth", { value: 900, configurable: true });
  log.dispatchEvent(new Event("scroll"));
  await until(() => marks().length === 20);
  expect([marks()[0].getAttribute("aria-label"), marks()[0].textContent]).toEqual(["Go to: Question 3", "Question 3"]);
  expect(marks().filter((m) => m.tabIndex === 0)).toHaveLength(1);
  let went = "";
  Element.prototype.scrollIntoView = function () { went = this.getAttribute("data-entry") ?? ""; };
  marks()[0].click();
  expect(went).toBe("u3");
});
