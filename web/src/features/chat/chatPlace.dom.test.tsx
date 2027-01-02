// The chat keeps the place where the user was reading when it is left (another tab or ticket) and shown again.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, test } from "bun:test";
import type { SessionEntry, Ticket } from "../../lib/api";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
Object.assign(globalThis, { EventSource: class extends EventTarget { close() {} } });

const at = (min: number) => new Date(Date.UTC(2026, 11, 24, 8, min)).toISOString();
const say = (uuid: string, min: number, role = "assistant", more: object = {}) => ({ uuid, role, kind: "text", text: `${uuid}.`, at: at(min), ...more }) as SessionEntry;
const talk = (n: number) => Array.from({ length: n }, (_, i) => say(`m${i}`, i, i % 2 ? "assistant" : "user"));
let entries: SessionEntry[] = [];
/** The board sends this many of the newest messages first; the rest is asked for. */
let tail = Infinity;
globalThis.fetch = (async (url: unknown) => {
  const u = new URL(String(url), "http://localhost:4000");
  if (/\/files|\/outputs/.test(u.pathname)) return Response.json([]);
  if (u.pathname.endsWith("/status")) return Response.json(null);
  const end = Number(u.searchParams.get("before") ?? entries.length);
  const start = Math.max(0, end - Number(u.searchParams.get("limit") ?? tail));
  return Response.json({ runs: [], files: [], options: [], start, entries: entries.slice(start, end) });
}) as unknown as typeof fetch;

// No layout in happy-dom: every message is ROW tall, the view is VIEW.
const ROW = 200, VIEW = 600;
const isLog = (e: Element) => e.classList.contains("chat-log");
const messages = (log: Element) => [...log.querySelectorAll("[data-entry]")];
Object.defineProperties(HTMLElement.prototype, {
  clientHeight: { configurable: true, get(this: HTMLElement) { return isLog(this) ? VIEW : 0; } },
  scrollHeight: { configurable: true, get(this: HTMLElement) { return isLog(this) ? messages(this).length * ROW : 0; } },
});
const box = (top: number, height: number) => ({ top, bottom: top + height, height, left: 0, right: 300, width: 300, x: 0, y: top }) as DOMRect;
HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
  const log = this.closest(".chat-log");
  if (!log || log === this) return box(0, isLog(this) ? VIEW : 0);
  const row = this.closest("[data-entry]");
  const card = this.closest("[data-send-card]");
  // A card takes no room here: it stands after the messages before it.
  if (card) return box(messages(log).filter((m) => m.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).length * ROW - log.scrollTop, 0);
  return box((row ? messages(log).indexOf(row) : messages(log).length) * ROW - log.scrollTop, ROW);
};

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { Chat } = await import("./Chat");
const { finishJump, pendingJump, requestChatJump } = await import("../chatsearch/chatJump");
const { finishCardAsk, takeCardFromHash } = await import("./sendCards");
let root: ReturnType<typeof createRoot> | null = null;
const leave = () => { act(() => root?.unmount()); root = null; document.body.innerHTML = ""; };
afterEach(leave);
afterAll(() => GlobalRegistrator.unregister());

async function show(id: string, more: object = {}, props: object = {}) {
  const t = { id, title: "Test", status: "review", sessionId: "s", body: "", ...more } as Ticket;
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root!.render(createElement(Chat, { slug: "board", ticket: t, tickets: [t], onOpenTicket: () => {}, onError: () => {}, ...props })));
  await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
}
const log = () => document.querySelector<HTMLElement>(".chat-log")!;
const topMessage = () => messages(log()).find((e) => e.getBoundingClientRect().bottom > 0)!.getAttribute("data-entry");
const scrollTo = (top: number) => act(async () => { log().scrollTop = top; log().dispatchEvent(new Event("scroll")); });
const END = (n: number) => n * ROW - VIEW;

test("back in a chat he was reading: the same message at the same height, not the end", async () => {
  entries = talk(20);
  await show("t_read");
  expect(log().scrollTop).toBe(END(20));
  await scrollTo(1050);
  leave();
  await show("t_read");
  expect(topMessage()).toBe("m5");
  expect(log().scrollTop).toBe(1050);
});

test("a chat left at its end opens at its end, also with new messages", async () => {
  entries = talk(20);
  await show("t_end");
  await scrollTo(1050);
  await scrollTo(END(20));
  leave();
  entries = talk(22);
  await show("t_end");
  expect(log().scrollTop).toBe(END(22));
});

const jumpButton = () => document.querySelector(".chat-jump, .jump-latest, [class*=jump]")?.textContent ?? null;
test("a reply that came meanwhile: the place stays and the button says so; without one it is only the arrow", async () => {
  entries = talk(20);
  await show("t_new");
  await scrollTo(1050);
  leave();
  await show("t_new");
  expect(jumpButton()).not.toContain("New");
  leave();
  entries = talk(22);
  await show("t_new");
  expect(log().scrollTop).toBe(1050);
  expect(jumpButton()).toContain("New");
});

test("each ticket has its own place, and one kept is still there after a look at another", async () => {
  entries = talk(20);
  await show("t_one");
  await scrollTo(450);
  leave();
  await show("t_two");
  expect(log().scrollTop).toBe(END(20));
  leave();
  await show("t_one");
  expect(log().scrollTop).toBe(450);
});

test("he was further up than what a chat opens with: it loads as far back as he had it", async () => {
  entries = talk(30);
  tail = Infinity;
  await show("t_far");
  await scrollTo(650);
  leave();
  tail = 10;
  await show("t_far");
  tail = Infinity;
  expect(messages(log())).toHaveLength(30);
  expect(topMessage()).toBe("m3");
  expect(log().scrollTop).toBe(650);
});

test("an open form still wins", async () => {
  entries = talk(20);
  await show("t_form");
  await scrollTo(1050);
  leave();
  entries = [...talk(20), say("f", 21, "assistant", { text: "", questions: [{ question: "Which?", options: [{ label: "A" }, { label: "B" }] }] })];
  await show("t_form");
  expect(document.querySelector(".qcard:not(.answered)")).not.toBeNull();
  expect(log().scrollTop).toBeGreaterThan(3000);
});

test("a search hit still wins", async () => {
  entries = talk(20);
  await show("t_hit");
  await scrollTo(1050);
  leave();
  requestChatJump({ board: "board", ticket: "t_hit", openIn: "t_hit", uuid: "m15", query: "m15" });
  await show("t_hit");
  finishJump(pendingJump() ?? { board: "", ticket: "", openIn: "", uuid: null, query: "", n: -1 });
  expect(log().scrollTop).not.toBe(1050);
});

test("an alert's link to a card still wins", async () => {
  entries = talk(20);
  await show("t_card");
  await scrollTo(1050);
  leave();
  location.hash = "#/board/t_card?card=c1";
  takeCardFromHash();
  await show("t_card");
  finishCardAsk();
  expect(log().scrollTop).toBe(END(20));
});

test("opened with Check: the message's card in the middle, held there while things load, until he scrolls", async () => {
  entries = talk(20);
  const sendCards = [{ id: "m_1", state: "waiting", version: 1, at: at(7), to: "Mei Ling", where: "WhatsApp", text: "Hi" }];
  const ticket = { sendCards, attention: { kind: "questions", label: "Send to Mei Ling?", since: at(7) } };
  const middle = 8 * ROW - VIEW / 2;
  await show("t_check", ticket);
  expect(log().scrollTop).toBe(END(20));
  await scrollTo(3000);
  leave();
  // Also over the place he left.
  await show("t_check", ticket, { onWrite: () => {} });
  await act(async () => { await new Promise((r) => setTimeout(r, 200)); });
  expect(log().scrollTop).toBe(middle);
  // The chat's own way back to its end, or a bar that comes on top, doesn't take it away.
  await act(async () => { log().scrollTop = END(20); await new Promise((r) => setTimeout(r, 60)); });
  expect(log().scrollTop).toBe(middle);
  log().dispatchEvent(new Event("wheel"));
  await scrollTo(450);
  await act(async () => { await new Promise((r) => setTimeout(r, 100)); });
  expect(log().scrollTop).toBe(450);
});

test("his own scroll right after coming back is never undone", async () => {
  entries = talk(20);
  await show("t_scroll");
  await scrollTo(1050);
  leave();
  await show("t_scroll");
  log().dispatchEvent(new Event("wheel"));
  await scrollTo(450);
  await act(async () => { await new Promise((r) => setTimeout(r, 100)); });
  expect(log().scrollTop).toBe(450);
});

test("the page loads a new version by itself: the open chat's place goes along, once", async () => {
  entries = talk(20);
  await show("t_load");
  await scrollTo(1050);
  const { keepPlacesForLoad, keepPlace, takePlacesAfterLoad } = await import("./chatPlace");
  keepPlacesForLoad();
  leave();
  // The new page starts without what this one remembered.
  keepPlace("board/t_load", null);
  takePlacesAfterLoad();
  await show("t_load");
  expect(log().scrollTop).toBe(1050);
  leave();
  keepPlace("board/t_load", null);
  takePlacesAfterLoad();
  await show("t_load");
  expect(log().scrollTop).toBe(END(20));
});

for (const when of ["opening", "already open", "older page"]) {
  test(`a message jump beats the form hold when ${when}`, async () => {
    entries = [...talk(20), say("f", 21, "assistant", { text: "", questions: [{ question: "Which?", options: [{ label: "A" }, { label: "B" }] }] })];
    const id = "t_jump_" + when;
    const jump = () => requestChatJump({ board: "board", ticket: id, openIn: when === "older page" ? "parent" : id, uuid: "m3", query: "m3" });
    const rect = Range.prototype.getBoundingClientRect;
    Range.prototype.getBoundingClientRect = () => box(3 * ROW - log().scrollTop, 20);
    try {
      tail = when === "older page" ? 5 : Infinity;
      if (when !== "already open") jump();
      await show(id, {}, { formRequest: 1 });
      expect(log().querySelector(".qcard:not(.answered)")).not.toBeNull();
      if (when === "already open") {
        expect(log().scrollTop).toBeGreaterThan(3000);
        await act(async () => jump());
      }
      await act(async () => { await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))); });
      expect(pendingJump()).toBeNull();
      expect(topMessage()).toBe("m1");
    } finally {
      tail = Infinity;
      Range.prototype.getBoundingClientRect = rect;
    }
  });
}

test("a form drawn after the jump waits for a new request to show it", async () => {
  entries = talk(20);
  const id = "t_late";
  const ticket = { id, title: "Test", status: "review", sessionId: "s", body: "" } as Ticket;
  const draw = (formRequest: number) => act(async () => root!.render(createElement(Chat, {
    slug: "board", ticket, tickets: [ticket], onOpenTicket: () => {}, onError: () => {}, formRequest,
  })));
  requestChatJump({ board: "board", ticket: id, openIn: id, uuid: "m3", query: "m3" });
  const rect = Range.prototype.getBoundingClientRect;
  Range.prototype.getBoundingClientRect = () => box(3 * ROW - log().scrollTop, 20);
  try {
    await show(id, {}, { formRequest: 1 });
    expect(pendingJump()).toBeNull();
    const form = log().appendChild(document.createElement("div"));
    form.className = "qcard";
    await draw(1);
    expect(topMessage()).toBe("m1");
    await draw(2);
    expect(log().scrollTop).toBeGreaterThan(3000);
  } finally { Range.prototype.getBoundingClientRect = rect; }
});

test("picking a result in a reopened ticket releases the saved scroll position", async () => {
  entries = talk(20);
  const id = "t_reopened";
  await show(id);
  await scrollTo(1050);
  leave();
  await show(id);
  expect(log().scrollTop).toBe(1050);
  const rect = Range.prototype.getBoundingClientRect;
  Range.prototype.getBoundingClientRect = () => box(3 * ROW - log().scrollTop, 20);
  try {
    await act(async () => requestChatJump({ board: "board", ticket: id, openIn: id, uuid: "m3", query: "m3" }));
    await act(async () => { await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))); });
    expect(pendingJump()).toBeNull();
    expect(topMessage()).toBe("m1");
  } finally { Range.prototype.getBoundingClientRect = rect; }
});
