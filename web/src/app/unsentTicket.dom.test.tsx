// A new ticket is never lost and never made twice: its words and an id stay on the phone until the board confirms it.
// The board here keeps ids as the real one does (test/contract/ticket-made-once.test.ts). A "reload" is what the browser
// sends (pagehide, hidden), then a new page over the same storage.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, mock, setSystemTime, test } from "bun:test";
import { settled, until } from "../lib/pageWait";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
afterAll(() => GlobalRegistrator.unregister());
Object.assign(globalThis, { EventSource: class { addEventListener() {} close() {} } });
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
// The alert's tap reaches the page through the service worker's message.
const worker = Object.assign(new EventTarget(), { getRegistration: async () => undefined, ready: new Promise(() => {}), register: async () => ({}) });
Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: worker });
Object.assign(window, { PushManager: class {}, Notification: Object.assign(class {}, { permission: "default" }), isSecureContext: true });
const { createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { App } = await import("./App");

const wait = <T,>(read: () => T | null | undefined | false) => until(read, 4000, String(read));
const SAFE = "This may not have been saved. Try again is safe: it won't be made twice.";
const get = <T extends HTMLElement = HTMLElement>(s: string) => document.querySelector<T>(s);
const original = globalThis.fetch;
type Made = { id: string; title: string; body: string; status: string };
let tickets: Made[];
let ids: Map<string, string>;
let posts: Record<string, unknown>[];
let asked: string[];
/** What happens to a POST: made and answered; made but the answer is lost; never reaches the board; hangs. */
let line: "ok" | "answer-lost" | "cut" | "hangs" | "refused";
/** The board knows the read that tells which ids made a ticket (an older one answers 404). */
let knows: boolean;
let visible: string;
let root: ReturnType<typeof createRoot> | null = null;
const full = (t: Made) => ({ ...t, tags: [], createdAt: "2026-12-24T10:00:00.000Z", updatedAt: "2026-12-24T10:00:00.000Z" });

beforeEach(() => {
  tickets = [{ id: "t_old", title: "Older", body: "", status: "backlog" }];
  ids = new Map();
  posts = [];
  asked = [];
  line = "ok";
  knows = true;
  visible = "visible";
  localStorage.clear();
  sessionStorage.clear();
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visible });
  globalThis.fetch = (async (path: string, init?: RequestInit) => {
    const url = new URL(path, location.href).pathname;
    if (url === "/api/profiles") return Response.json(["east", "west"].map((slug) => ({ slug, name: slug, path: "/" + slug })));
    if (url.endsWith("/teammates")) return Response.json({ default: "a".repeat(32), teammates: ["pip", "mo"].map((handle, i) => (
      { name: "ab"[i].repeat(32), botId: "ab"[i].repeat(32), handle, label: handle, runsOn: { ai: "claude" }, canWork: true, isDefault: !i })) });
    if (url.includes("/new-tickets/")) {
      asked.push(url);
      if (!knows) return Response.json({ error: "not found" }, { status: 404 });
      const t = ids.get(url.split("/").at(-1)!);
      return Response.json(t ? { made: true, ticket: tickets.some((x) => x.id === t) ? t : null } : { made: false });
    }
    if (url.endsWith("/tickets") && init?.method === "POST") {
      const input = JSON.parse(String(init.body));
      posts.push(input);
      if (line === "refused") return Response.json({ error: "title is too odd" }, { status: 400 });
      if (line === "cut") throw new TypeError("Failed to fetch");
      if (line === "hangs") return new Promise((_, no) => init.signal?.addEventListener("abort", () => no(new DOMException("", "AbortError"))));
      const before = ids.get(input.requestId);
      let t = tickets.find((x) => x.id === before);
      if (before && !t) return Response.json({ error: "This ticket was made, but it isn't on this board any more." }, { status: 410 });
      if (!t) tickets.push(t = { id: `t_${tickets.length}`, title: input.title, body: input.body, status: input.status });
      if (input.requestId) ids.set(input.requestId, t.id);
      if (line === "answer-lost") throw new TypeError("Failed to fetch");
      return Response.json({ ...full(t), ...(before ? { sentBefore: "2026-12-24T10:00:00.000Z" } : {}) });
    }
    if (url.endsWith("/tickets")) return Response.json({ tickets: tickets.map(full), doneTotal: 0 });
    const one = tickets.find((t) => url.endsWith("/tickets/" + t.id));
    if (one) return Response.json(full(one));
    return new Promise(() => {});
  }) as unknown as typeof fetch;
});
afterEach(() => { root?.unmount(); root = null; document.body.innerHTML = ""; globalThis.fetch = original; setSystemTime(); });

async function load(hash = "#/east") {
  history.replaceState(null, "", "/" + hash);
  root = createRoot(document.body.appendChild(document.createElement("div")));
  root.render(createElement(App));
  await wait(() => !!get(".card"));
}
/** The page goes for good, as in a browser: nothing of React's own clean-up reaches storage. */
async function gone(how: "closed" | "killed" = "closed") {
  if (how === "closed") window.dispatchEvent(new Event("pagehide"));
  visible = "hidden";
  document.dispatchEvent(new Event("visibilitychange"));
  const saved = { ...localStorage };
  root!.unmount();
  root = null;
  await settled(5);
  document.body.innerHTML = "";
  localStorage.clear();
  for (const [k, v] of Object.entries(saved)) localStorage.setItem(k, v as string);
  visible = "visible";
}
const type = (s: string, v: string) => {
  const el = get(s)!;
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!.call(el, v);
  el.dispatchEvent(new Event("input", { bubbles: true }));
};
const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].filter((b) => b.textContent!.includes(label)).at(-1)!;
const save = () => button("Save for later");
const form = () => get(".new-ticket-modal");
const words = () => [get<HTMLInputElement>("#new-ticket-title")!.value, get<HTMLTextAreaElement>("#new-ticket-note")!.value];
const error = () => get(".new-ticket-modal .form-error")?.textContent;
async function write(title = "Bread", body = "Three loaves") {
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "n", code: "KeyN" }));
  await wait(() => !!form());
  type("#new-ticket-title", title);
  type("#new-ticket-note", body);
  await wait(() => !save().disabled);
}
const press = async () => { const n = posts.length; save().click(); await wait(() => posts.length > n); };
const failed = async () => { await press(); await wait(() => !!error()); };
const count = (title: string) => tickets.filter((t) => t.title === title).length;
const kept = () => Object.keys(localStorage).filter((k) => k.startsWith("ckanban.newTicket."));

test("put away while saving, and it never got there: New ticket opens by itself with the words, choices and one line", async () => {
  await load();
  line = "hangs";
  await write();
  button("Just do it").click();
  await wait(() => get(".new-ticket-modal .segmented .on")?.textContent?.includes("Just do it"));
  await press();
  await gone("killed");
  line = "ok";
  await load();
  await wait(() => !!form());
  expect(words()).toEqual(["Bread", "Three loaves"]);
  expect(error()).toBe(SAFE);
  expect(get(".new-ticket-modal .segmented .on")?.textContent).toContain("Just do it");
  await press();
  await wait(() => !form());
  expect(posts[1].requestId).toBe(posts[0].requestId);
  expect(posts[1]).toEqual(posts[0]);
  expect([count("Bread"), kept()]).toEqual([1, []]);
});

test("put away while saving, and it did get there: nothing shows and nothing stays", async () => {
  await load();
  line = "answer-lost";
  await write();
  await press();
  await gone();
  await load();
  await wait(() => asked.length > 0 && !kept().length);
  await settled(20);
  expect(form()).toBeNull();
  expect(count("Bread")).toBe(1);
});

test("answer lost, pressed again: the same id, one ticket, and the form closes", async () => {
  await load();
  line = "answer-lost";
  await write();
  await failed();
  expect(error()).toBe(SAFE);
  line = "ok";
  await press();
  await wait(() => !form());
  expect(posts[0].requestId).toBeTruthy();
  expect(posts[1].requestId).toBe(posts[0].requestId);
  expect([count("Bread"), kept()]).toEqual([1, []]);
});

test("words changed after a lost answer: the form stays, says so and links to the ticket", async () => {
  await load();
  line = "answer-lost";
  await write();
  await failed();
  line = "ok";
  type("#new-ticket-note", "Four loaves");
  await press();
  await wait(() => error()?.includes("This ticket was already made"));
  expect(words()).toEqual(["Bread", "Four loaves"]);
  expect([count("Bread"), kept()]).toEqual([1, []]);
  // The link opens it, and the changed words wait for the next New ticket.
  button("Open the ticket").click();
  await wait(() => location.hash === "#/east/t_1" && !form());
  expect(JSON.parse(localStorage.getItem("ckanban.shareDraft")!).east.body).toBe("Four loaves");
});

test("words changed after a lost answer, then the app dropped: the same line, not silence", async () => {
  await load();
  line = "answer-lost";
  await write();
  await failed();
  type("#new-ticket-note", "Four loaves");
  await settled(5);
  await gone();
  line = "ok";
  await load();
  await wait(() => !!form());
  expect(words()).toEqual(["Bread", "Four loaves"]);
  expect(error()).toContain("This ticket was already made");
  // A further save is a ticket of its own.
  await press();
  await wait(() => !form());
  expect(posts[1].requestId).not.toBe(posts[0].requestId);
});

test("made and deleted since: the board says so, and the next save makes a new one", async () => {
  await load();
  line = "answer-lost";
  await write();
  await failed();
  tickets.pop();
  line = "ok";
  await press();
  await wait(() => error()?.includes("isn't on this board any more"));
  expect(error()).not.toContain(SAFE);
  await press();
  await wait(() => !form());
  expect(posts[2].requestId).not.toBe(posts[0].requestId);
  expect(count("Bread")).toBe(1);
});

test("a clear refusal keeps nothing back and frees the id", async () => {
  await load();
  line = "refused";
  await write();
  await failed();
  expect([error(), kept()]).toEqual(["title is too odd", []]);
  line = "ok";
  await press();
  await wait(() => !form());
  expect(posts[1].requestId).not.toBe(posts[0].requestId);
});

test("discarded: it never comes back", async () => {
  await load();
  line = "cut";
  await write();
  await failed();
  expect(kept()).toHaveLength(1);
  get('.new-ticket-modal [aria-label="Close"]')!.click();
  await wait(() => !!get(".confirm"));
  button("Discard").click();
  await wait(() => !form());
  expect(kept()).toEqual([]);
});

test("two tabs: one still on its way isn't offered elsewhere before its time is up", async () => {
  await load();
  line = "hangs";
  await write();
  await press();
  // Another tab: its own session storage, and nothing told it that the first one's page is gone.
  await gone("killed");
  sessionStorage.clear();
  await load();
  await settled(30);
  expect([form(), asked]).toEqual([null, []]);
  root!.unmount();
  document.body.innerHTML = "";
  setSystemTime(new Date(Date.now() + 31_000));
  await load();
  await wait(() => !!form());
  expect(words()).toEqual(["Bread", "Three loaves"]);
});

test("a board that can't answer yet: nothing opens and nothing is thrown away", async () => {
  await load();
  line = "cut";
  await write();
  await failed();
  await gone();
  knows = false;
  await load();
  await wait(() => asked.length > 0);
  await settled(20);
  expect(form()).toBeNull();
  expect(kept()).toHaveLength(1);
});

const tapAlert = (hash: string) => worker.dispatchEvent(new MessageEvent("message", { data: { type: "open", hash } }));

test("an alert over a half-written ticket opens at once; the words are kept from before, other closings still ask", async () => {
  await load();
  await write();
  tapAlert("#/east/t_old");
  await wait(() => !!get("aside.panel"));
  await wait(() => !form());
  expect(get(".confirm")).toBeNull();
  expect(location.hash).toBe("#/east/t_old");
  get("aside.panel")!.dispatchEvent(new KeyboardEvent("keydown", { key: "n", code: "KeyN", bubbles: true }));
  await wait(() => !!form());
  expect(words()).toEqual(["Bread", "Three loaves"]);
  expect(get(".new-ticket-kept")).not.toBeNull();
  get('.new-ticket-modal [aria-label="Close"]')!.click();
  await wait(() => !!get(".confirm"));
  expect(get(".confirm")!.textContent).toContain("Discard draft?");
});

test("an alert while it is being saved: once its ticket closes, the board is asked and the words come back", async () => {
  await load();
  line = "hangs";
  await write();
  await press();
  tapAlert("#/east/t_old");
  await wait(() => !!get("aside.panel") && !form());
  await settled(100);
  expect(form()).toBeNull();
  get('aside.panel [aria-label^="Close"]')!.click();
  await wait(() => !!form());
  expect([words(), error()]).toEqual([["Bread", "Three loaves"], SAFE]);
});
