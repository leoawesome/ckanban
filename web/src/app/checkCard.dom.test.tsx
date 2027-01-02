// Check on a message to send (board, Inbox, "Since you left") opens the ticket's chat with that message's card in view.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { settled, until as wait } from "../lib/pageWait";

GlobalRegistrator.register({ url: "http://localhost:4000/#/east" });
afterAll(() => GlobalRegistrator.unregister());
Object.assign(globalThis, { EventSource: class { addEventListener() {} close() {} } });
window.matchMedia = ((q: string) => ({ get matches() { return /^\(max-width: 720px\)$/.test(q) && innerWidth <= 720; }, addEventListener() {}, removeEventListener() {} })) as never;
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
/** No layout here: the tests say what is in view. */
let watched: { el: Element; tell: (on: boolean) => void }[] = [];
const inView = async (id: string, on: boolean) => {
  for (const w of watched) if ((w.el as HTMLElement).dataset?.sendCard === id && w.el.isConnected) w.tell(on);
  await settled(20);
};
Object.assign(globalThis, { IntersectionObserver: class {
  constructor(private cb: (e: object[]) => void) {}
  private mine: object[] = [];
  observe(el: Element) { const w = { el, tell: (on: boolean) => this.cb([{ target: el, isIntersecting: on }]) }; this.mine.push(w); watched.push(w); }
  unobserve(el: Element) { watched = watched.filter((w) => w.el !== el || !this.mine.includes(w)); }
  disconnect() { watched = watched.filter((w) => !this.mine.includes(w)); }
} });
/** The cards the page rang (chatPlace.dom.test.tsx has where they stand then). */
let shown: (string | undefined)[] = [];
new MutationObserver((list) => {
  for (const m of list) {
    const el = m.target as HTMLElement;
    if (el.dataset?.sendCard && el.classList.contains("attn-flash") && !m.oldValue?.includes("attn-flash")) shown.push(el.dataset.sendCard);
  }
}).observe(document, { subtree: true, attributes: true, attributeFilter: ["class"], attributeOldValue: true });
const { createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { App } = await import("./App");

const get = <T extends HTMLElement = HTMLElement>(s: string) => document.querySelector<T>(s);
const button = (within: string, words: string) => [...document.querySelectorAll<HTMLElement>(`${within} button, ${within} .btn`)].find((b) => b.textContent?.startsWith(words));
const original = globalThis.fetch;
let root: ReturnType<typeof createRoot> | null = null;
let posted: string[] = [];
beforeEach(() => { shown = []; posted = []; watched = []; localStorage.clear(); });
afterEach(() => {
  root?.unmount();
  document.body.innerHTML = "";
  globalThis.fetch = original;
  history.replaceState(null, "", "#/east");
});

// Keep the cards between chat entries and the Inbox row inside its first week.
const start = Date.now() - 30 * 60_000;
const minute = (min: number) => new Date(start + min * 60_000).toISOString();
const card = (id: string, state = "waiting", min = 5) => ({ id, state, version: 1, at: minute(min), to: id, where: "WhatsApp", text: `Hi ${id}` });
async function board({ width = 1280, recap = false, label = "Send to m_ann?", cards = [card("m_ann")], running = false }: { width?: number; recap?: boolean; label?: string; cards?: object[]; running?: boolean } = {}) {
  window.happyDOM.setInnerWidth(width);
  const at = minute(30);
  const attention = { kind: "questions", label, since: at };
  const ticket = { id: "t_msg", title: "Quotation", status: running ? "in_progress" : "review", running, tags: [], needs: [], createdAt: at, updatedAt: at, body: "", sessionId: "s1", desk: { who: "claude", state: running ? "working" : "need" }, attention, sendCards: cards,
    session: { lastMessage: { role: "assistant", text: "Ready", at }, openQuestions: 0 } };
  const entries = Array.from({ length: 20 }, (_, i) => ({ uuid: `e${i}`, at: minute(i + 0.5), role: i % 2 ? "assistant" : "user", kind: "text", text: `Line ${i}` }));
  const row = { ...ticket, profile: "east", profileName: "East", group: "needs", line: "To m_ann", changedAt: at };
  if (recap) localStorage.setItem("ckanban.recap.seenAt", String(Date.now() - 7_200_000));
  globalThis.fetch = (async (path: string, init?: RequestInit) => {
    const url = new URL(path, location.href);
    if (init?.method && init.method !== "GET") posted.push(url.pathname);
    if (url.pathname === "/api/profiles") return Response.json([{ slug: "east", name: "east", path: "/east" }]);
    if (url.searchParams.get("scope") === "since") return Response.json({ tickets: [row], total: 1, boards: 1, counts: { needs: 1, working: 0, finished: 0 } });
    if (url.pathname === "/api/inbox") return Response.json([{ profile: "east", profileName: "East", id: ticket.id, title: ticket.title, ask: "To m_ann", attention }]);
    if (url.pathname.endsWith("/tickets")) return Response.json({ tickets: [ticket], doneTotal: 0 });
    if (url.pathname.endsWith("/conversation")) return Response.json({ entries, start: 0 });
    if (/\/(files|outputs)$/.test(url.pathname)) return Response.json([]);
    return new Promise(() => {});
  }) as unknown as typeof fetch;
  root = createRoot(document.body.appendChild(document.createElement("div")));
  root.render(createElement(App));
  await wait(() => get(recap ? ".recap-row" : ".sortable-card .card-act"));
}
const chatIn = async () => { await wait(() => get(".panel-main .send-card"), 10_000); await settled(200); };
const sends = () => posted.filter((p) => /send/.test(p));

test.each([1280, 390])("Check on the board, in the Inbox and in Since you left leads to the card (width %p); it sends nothing", async (width) => {
  const ways: Record<string, () => Promise<unknown>> = {
    board: async () => button(".sortable-card", "Check")!.click(),
    inbox: async () => {
      if (width === 390) [...document.querySelectorAll<HTMLElement>(".phone-nav button, .phone-nav a")].find((b) => /Inbox/.test(b.textContent + (b.ariaLabel ?? "")))!.click();
      else document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "i", bubbles: true, cancelable: true }));
      (await wait(() => get(".inbox-actions .btn"))).click();
    },
    recap: async () => button(".recap-row", "Check")!.click(),
  };
  for (const [name, press] of Object.entries(ways)) {
    shown = [];
    await board({ width, recap: name === "recap" });
    await press();
    await chatIn();
    expect([name, shown]).toEqual([name, ["m_ann"]]);
    expect(document.activeElement?.matches("textarea, input")).toBe(false);
    expect(sends()).toEqual([]);
    root!.unmount();
    root = null;
    document.body.innerHTML = "";
    localStorage.clear();
    history.replaceState(null, "", "#/east");
  }
});

test("also while the ticket works; opened by the card itself it stays as it was", async () => {
  await board({ running: true });
  button(".sortable-card", "Check")!.click();
  await chatIn();
  expect(shown).toEqual(["m_ann"]);
  root!.unmount();
  document.body.innerHTML = "";
  history.replaceState(null, "", "#/east");
  shown = [];
  await board();
  get(".sortable-card .card")!.click();
  await chatIn();
  expect(shown).toEqual([]);
});

test("Check again on the card of the ticket that is open leads there again", async () => {
  await board();
  button(".sortable-card", "Check")!.click();
  await chatIn();
  get(".send-card")!.classList.remove("attn-flash");
  button(".sortable-card", "Check")!.click();
  await settled(200);
  expect(shown).toEqual(["m_ann", "m_ann"]);
});

test("two waiting: it is the one the row names; a failed one comes before one with its yes", async () => {
  await board({ label: "Send 2 messages?", cards: [card("m_yes", "approved"), card("m_ann", "waiting", 4), card("m_ben", "waiting", 9)] });
  button(".sortable-card", "Check")!.click();
  await chatIn();
  expect(shown).toEqual(["m_ann"]);
  root!.unmount();
  document.body.innerHTML = "";
  history.replaceState(null, "", "#/east");
  shown = [];
  await board({ label: "A message was not sent", cards: [card("m_yes", "approved"), card("m_ben", "failed", 9)] });
  button(".sortable-card", "Check")!.click();
  await chatIn();
  expect(shown).toEqual(["m_ben"]);
});

test("on the phone the bar has Check only while the card is out of view, and Check brings it back", async () => {
  await board({ width: 390 });
  get(".sortable-card .card")!.click();
  await chatIn();
  const bar = () => button(".dk-strip", "Check");
  await inView("m_ann", true);
  expect(bar()).toBeUndefined();
  await inView("m_ann", false);
  expect(bar()).toBeDefined();
  shown = [];
  bar()!.click();
  await settled(200);
  expect(shown).toEqual(["m_ann"]);
  await inView("m_ann", true);
  expect(bar()).toBeUndefined();
  expect(sends()).toEqual([]);
});

test("a computer keeps its button at the side: no second one on top", async () => {
  await board();
  get(".sortable-card .card")!.click();
  await chatIn();
  await inView("m_ann", false);
  expect(button(".dk-strip", "Check")).toBeUndefined();
});

test.each([1, 2])("key A goes to the card the row names, with the keyboard on the card itself: Enter then sends nothing (%p cards)", async (n) => {
  await board({ label: n === 1 ? "Send to m_ann?" : "Send 2 messages?", cards: [card("m_ann", "waiting", 4), card("m_ben", "waiting", 9)].slice(0, n) });
  get(".sortable-card .card")!.click();
  await chatIn();
  // With two, the other card in view doesn't take the side button away.
  await inView("m_ben", true);
  expect(button(".ticket-footer", "Check")).toBeDefined();
  document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true, cancelable: true }));
  await settled(250);
  expect(shown).toEqual(["m_ann"]);
  const on = document.activeElement as HTMLElement;
  expect(on.dataset.sendCard).toBe("m_ann");
  // As a browser does: Enter presses the button that has the keyboard.
  if (on.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })) && on.matches("button")) on.click();
  await settled(100);
  expect(sends()).toEqual([]);
});
