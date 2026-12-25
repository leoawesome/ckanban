// New messages come while the user changes the text on a message's card: the field keeps the cursor and stays in view.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, test } from "bun:test";
import type { SessionEntry, Ticket } from "../../lib/api";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
let source: { onmessage?: (e: object) => void } | null = null;
Object.assign(globalThis, { EventSource: class { constructor() { source = this; } addEventListener() {} close() {} } });

const at = (min: number) => new Date(Date.UTC(2026, 11, 24, 8, min)).toISOString();
const say = (uuid: string, min: number, role = "assistant", more: object = {}) => ({ uuid, role, kind: "text", text: `${uuid}.`, at: at(min), ...more }) as SessionEntry;
const talk = (n: number) => Array.from({ length: n }, (_, i) => say(`m${i}`, i, i % 2 ? "assistant" : "user"));
let entries: SessionEntry[] = [];
globalThis.fetch = (async (url: unknown) => {
  const u = new URL(String(url), "http://localhost:4000");
  if (/\/files|\/outputs/.test(u.pathname)) return Response.json([]);
  if (u.pathname.endsWith("/status")) return Response.json(null);
  const end = Number(u.searchParams.get("before") ?? entries.length);
  const start = Math.max(0, end - Number(u.searchParams.get("limit") ?? 1000));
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
const { setCardDraft } = await import("./sendCards");
const root = createRoot(document.body.appendChild(document.createElement("div")));
afterEach(() => { act(() => root.unmount()); setCardDraft("m_1", null); });
afterAll(() => GlobalRegistrator.unregister());

const draw = async (more: object = {}) => {
  const card = { id: "m_1", state: "waiting", version: 1, at: at(20), to: "Mei Ling", where: "WhatsApp", text: "Saturday at 10am?", ...more };
  const t = { id: "t_1", title: "Test", status: "review", sessionId: "s", body: "", sendCards: [card] } as unknown as Ticket;
  await act(async () => root.render(createElement(Chat, { slug: "board", ticket: { ...t, updatedAt: String(entries.length) } as Ticket, tickets: [t], onOpenTicket: () => {}, onError: () => {} })));
  // The board says there is more to read; the chat loads it a moment later.
  await act(async () => { await new Promise((r) => setTimeout(r, 30)); source!.onmessage!({ data: JSON.stringify({ type: "session.updated", profile: "board", id: "t_1" }) }); });
  await act(async () => { await new Promise((r) => setTimeout(r, 800)); });
};

test("the field he types in keeps the cursor and stays in view, also when the AI changes the card", async () => {
  entries = talk(20);
  await draw();
  const log = document.querySelector<HTMLElement>(".chat-log")!;
  const field = () => document.querySelector<HTMLTextAreaElement>("[data-send-card] textarea")!;
  await act(async () => { [...document.querySelectorAll("button")].find((b) => b.textContent === "Edit")!.click(); });
  await act(async () => { field().focus(); field().setSelectionRange(3, 5); });
  entries = [...talk(20), ...Array.from({ length: 10 }, (_, i) => say(`n${i}`, 30 + i, i % 2 ? "assistant" : "user"))];
  await draw({ version: 2, askedAt: at(39), text: "Monday?" });
  expect(messages(log)).toHaveLength(30);
  // Still after message 20, with the ten new ones under it.
  expect(field().closest("[data-send-card]")!.nextElementSibling).not.toBeNull();
  expect(document.activeElement === field()).toBe(true);
  expect([field().selectionStart, field().selectionEnd]).toEqual([3, 5]);
  const top = field().getBoundingClientRect().top;
  expect(top >= 0 && top < VIEW).toBe(true);
  // Done typing: the chat follows its end again with the next message.
  await act(async () => field().blur());
  entries = [...entries, say("last", 45)];
  await draw({ version: 2, askedAt: at(39), text: "Monday?" });
  expect(log.scrollTop).toBe(31 * ROW - VIEW);
});
