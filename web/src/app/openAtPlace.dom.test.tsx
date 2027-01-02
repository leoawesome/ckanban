// Add keys, Connect a service, Open plan and a feature's failed or asking task: the button opens at the thing it names.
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
const inView = async (sel: string, on: boolean) => {
  for (const w of watched) if (w.el.matches(sel) && w.el.isConnected) w.tell(on);
  await settled(20);
};
Object.assign(globalThis, { IntersectionObserver: class {
  constructor(private cb: (e: object[]) => void) {}
  private mine: object[] = [];
  observe(el: Element) { const w = { el, tell: (on: boolean) => this.cb([{ target: el, isIntersecting: on }]) }; this.mine.push(w); watched.push(w); }
  unobserve(el: Element) { watched = watched.filter((w) => w.el !== el || !this.mine.includes(w)); }
  disconnect() { watched = watched.filter((w) => !this.mine.includes(w)); }
} });
/** What the page rang, by its first class or its card. */
let rang: string[] = [];
new MutationObserver((list) => {
  for (const m of list.filter((x, i) => list.findIndex((y) => y.target === x.target) === i)) {
    const el = m.target as HTMLElement;
    if (el.classList?.contains("attn-flash") && !m.oldValue?.includes("attn-flash")) rang.push(el.classList.contains("connect-box") ? "connect" : el.classList[0]);
  }
}).observe(document, { subtree: true, attributes: true, attributeFilter: ["class"], attributeOldValue: true });
const { createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { App } = await import("./App");

const get = <T extends HTMLElement = HTMLElement>(s: string) => document.querySelector<T>(s);
const button = (within: string, words: string) => [...document.querySelectorAll<HTMLElement>(`${within} button, ${within} .btn`)].find((b) => b.textContent?.startsWith(words));
const original = globalThis.fetch;
let root: ReturnType<typeof createRoot> | null = null;
let posted: string[] = [], asked: string[] = [];
const clear = () => {
  root?.unmount();
  root = null;
  document.body.innerHTML = "";
  localStorage.clear();
  history.replaceState(null, "", "#/east");
  rang = []; posted = []; asked = []; watched = [];
};
beforeEach(clear);
afterEach(() => { clear(); globalThis.fetch = original; });

// A row waiting over a week is folded under Older.
const now = Date.now();
const at = new Date(now).toISOString();
const say = (i: number, more: object = {}) => ({ uuid: `e${i}`, at: new Date(now - (150 - i) * 60_000).toISOString(), role: i % 2 ? "assistant" : "user", kind: "text", text: `Line ${i}`, ...more });
const KEYS = { role: "assistant", text: "", keys: { keys: [{ envName: "SHOP_TOKEN", label: "Shop token" }] } };
const CONNECT = { role: "assistant", text: "", connect: { service: "claude.ai Gmail", reason: "to find the invoice" } };
/** 20 messages, the box at `boxAt`; the board sends the newest `tail` first. */
interface Scene { width?: number; attention?: object; box?: object; boxAt?: number; tail?: number; ticket?: object; more?: object[]; hold?: Promise<unknown>; broken?: boolean; status?: Promise<object> }
async function board({ width = 1280, attention = { kind: "questions", label: "Add keys", since: at }, box, boxAt = 3, tail = 100, ticket: own = {}, more = [], hold, broken, status }: Scene = {}) {
  window.happyDOM.setInnerWidth(width);
  const ticket = { id: "t_box", title: "Orders", status: "review", tags: [], needs: [], createdAt: at, updatedAt: at, body: "", sessionId: "s1", desk: { who: "claude", state: "need" }, attention,
    session: { lastMessage: { role: "assistant", text: "Ready", at }, openQuestions: 0 }, ...own };
  const entries = Array.from({ length: 20 }, (_, i) => say(i, box && i === boxAt ? box : {}));
  globalThis.fetch = (async (path: string, init?: RequestInit) => {
    const url = new URL(path, location.href);
    if (init?.method && init.method !== "GET") posted.push(url.pathname);
    if (url.pathname === "/api/profiles") return Response.json([{ slug: "east", name: "east", path: "/east" }]);
    if (url.pathname === "/api/inbox") return Response.json([{ profile: "east", profileName: "East", id: ticket.id, title: ticket.title, attention: ticket.attention }]);
    if (url.pathname.endsWith("/tickets")) return Response.json({ tickets: [ticket, ...more], doneTotal: 0 });
    if (url.pathname.endsWith("/conversation")) {
      asked.push(url.pathname);
      await hold;
      if (broken) return Response.json({ error: "no disk" }, { status: 500 });
      const end = Number(url.searchParams.get("before") ?? entries.length);
      const start = Math.max(0, end - (url.searchParams.has("before") ? Number(url.searchParams.get("limit") ?? 100) : tail));
      return Response.json({ entries: entries.slice(start, end), start });
    }
    if (/\/(files|outputs)$/.test(url.pathname)) return Response.json([]);
    if (status && url.pathname.endsWith("/status")) return Response.json(await status);
    if (url.pathname === "/api/mcp") return Response.json({ servers: [] });
    return new Promise(() => {});
  }) as unknown as typeof fetch;
  root = createRoot(document.body.appendChild(document.createElement("div")));
  root.render(createElement(App));
  await wait(() => get(".sortable-card .card-act"));
}
const fromInbox = async (width: number) => {
  if (width === 390) [...document.querySelectorAll<HTMLElement>(".phone-nav button, .phone-nav a")].find((b) => /Inbox/.test(b.textContent + (b.ariaLabel ?? "")))!.click();
  else document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "i", bubbles: true, cancelable: true }));
  (await wait(() => get(".inbox-actions .btn"))).click();
};
const key = (k: string) => (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }));
const typing = () => !!document.activeElement?.matches("textarea, input");

for (const [label, box, sel, ring] of [["Add keys", KEYS, ".keys-box", "keys-box"], ["Connect a service", CONNECT, ".connect-box", "connect"]] as const) {
  const attention = { kind: "questions", label, since: at };
  test.each([1280, 390])(`${label} on the board and in the Inbox leads to the box, also one older than the loaded chat (width %p)`, async (width) => {
    for (const tail of [100, 5]) for (const way of ["board", "inbox"]) {
      await board({ width, attention, box, tail });
      if (way === "board") button(".sortable-card", label)!.click();
      else await fromInbox(width);
      await wait(() => get(`.panel-main ${sel}:not(.done)`), 10_000);
      await settled(250);
      expect([tail, way, rang]).toEqual([tail, way, [ring]]);
      expect(typing()).toBe(false);
      expect(posted.filter((p) => /key|connect|chat$/i.test(p))).toEqual([]);
      clear();
    }
  });

  test(`${label}: the phone's bar has the button only while the box is out of view or not loaded, and it brings the box`, async () => {
    await board({ width: 390, attention, box, tail: 5 });
    get(".sortable-card .card")!.click();
    await wait(() => get(".panel-main [data-entry]"), 10_000);
    await settled(100);
    expect(get(`.panel-main ${sel}`)).toBeNull();
    const bar = () => button(".dk-strip", label);
    bar()!.click();
    await wait(() => get(`.panel-main ${sel}`), 10_000);
    await settled(250);
    expect(rang).toEqual([ring]);
    expect(typing()).toBe(false);
    await inView(sel, true);
    expect(bar()).toBeUndefined();
    await inView(sel, false);
    expect(bar()).toBeDefined();
  });

  test(`${label}: key A on a computer brings a box that isn't loaded, with the keyboard in it`, async () => {
    await board({ attention, box, tail: 5 });
    get(".sortable-card .card")!.click();
    await wait(() => get(".panel-main [data-entry]"), 10_000);
    await settled(50);
    key("a");
    await wait(() => get(`.panel-main ${sel}`), 10_000);
    await settled(250);
    expect(rang).toEqual([ring]);
    // In the key's field; a connect box has only buttons, and Enter right after must not press one.
    expect(label === "Add keys" ? typing() : document.activeElement === get(sel)).toBe(true);
  });
}

test("no box anywhere: it looks once through the chat, rings nothing and stops", async () => {
  await board({ tail: 5 });
  button(".sortable-card", "Add keys")!.click();
  await wait(() => document.querySelectorAll(".panel-main [data-entry]").length === 20, 10_000);
  await settled(200);
  const n = asked.length;
  await settled(200);
  expect([rang, asked.length]).toEqual([[], n]);
});

const plan = { attention: { kind: "blocked", label: "Plan stuck", since: at }, ticket: { main: true, plan: { state: "stuck", reason: "Two tasks wait." } },
  more: [{ id: "t_task", title: "Cart", status: "backlog", tool: true, partOf: "t_box", parentId: "t_box", tags: [], needs: [], createdAt: at, updatedAt: at, body: "" }] };
test.each([1280, 390])("Open plan on the board and in the Inbox opens the Tasks tab at the reason; the card itself opens the chat (width %p)", async (width) => {
  for (const way of ["board", "inbox"]) {
    await board({ width, ...plan });
    if (way === "board") button(".sortable-card", "Open plan")!.click();
    else await fromInbox(width);
    await wait(() => get(".panel-tasks .plan-reason"), 10_000);
    await settled(200);
    expect([way, rang]).toEqual([way, ["field-help"]]);
    expect(document.activeElement?.matches("button")).toBe(false);
    // He can leave it for the chat, and nothing takes him back.
    button(".ticket-views, [role=tablist]", "Chat")!.click();
    await wait(() => get(".panel-main .chat-log"));
    await settled(100);
    expect(get(".panel-tasks")).toBeNull();
    clear();
  }
  await board({ width, ...plan });
  get(".sortable-card .card")!.click();
  await wait(() => get(".panel-main .chat-log"), 10_000);
  await settled(100);
  expect(get(".panel-tasks")).toBeNull();
});

test("Open plan: a status that takes long still ends at the reason, with the ring and the keyboard", async () => {
  let come = (_: object) => {};
  await board({ ...plan, ticket: { ...plan.ticket, statusAt: at }, status: new Promise((yes) => { come = yes; }) });
  button(".sortable-card", "Open plan")!.click();
  await wait(() => get(".panel-tasks .family-tab"), 10_000);
  // Longer than the 3 seconds the jump looks for its place on a tab that is drawn.
  await settled(3_300);
  expect(!!get(".plan-reason")).toBe(false);
  come({ saved: null, facts: { needsYou: [], broken: [], groups: [], loose: { counts: {}, total: 1 }, rounds: [], prs: [], subFeatures: [] } });
  await wait(() => get(".panel-tasks .plan-reason.attn-flash"), 3_000);
  expect(document.activeElement === get(".plan-reason")).toBe(true);
}, 20_000);

const task = { id: "t_task", title: "Cart", status: "review", outcome: "failed", error: "Exit 1", tool: true, partOf: "t_box", parentId: "t_box", tags: [], needs: [], createdAt: at, updatedAt: at, body: "", sessionId: "s2", session: {} };
const press = async (words: string) => {
  get(".sortable-card .card")!.click();
  await wait(() => get(".panel-main [data-entry]"), 10_000);
  button(".ticket-footer", words)!.click();
};
test.each([
  ["blocked", "Build: Cart is blocked", "See what is needed"], ["failed", "Cart failed: Exit 1", "See what went wrong"], ["questions", "Cart asks a question", "Answer questions"],
])("a feature's task (%s): the button opens that task, named by its id or, when the plan stopped with it, only by the line", async (kind, label, words) => {
  const asks = { ...task, outcome: kind === "questions" ? "needs_input" : kind };
  // A task with a shorter title that the line starts with too is not the one.
  const other = { ...asks, id: "t_other", title: "Car", createdAt: new Date(now - 86_400_000).toISOString() };
  for (const by of [{ kind, stepId: "t_task" }, { kind: "blocked" }]) {
    await board({ ticket: { main: true, outcome: "done" }, more: [other, asks], attention: { label, since: at, step: kind, ...by } });
    await press("stepId" in by ? words : "See what is needed");
    expect((await wait(() => get(".task-sheet"), 5_000)).textContent).toContain("Cart");
    expect(rang).toEqual([]);
    clear();
  }
});
test("a main ticket that is blocked itself, or whose line names no task here, stays in its own chat", async () => {
  for (const [outcome, label] of [["blocked", "Cart is blocked"], ["done", "Payment is blocked"]]) {
    await board({ ticket: { main: true, outcome }, more: [task], attention: { kind: "blocked", label, since: at, step: "blocked" } });
    await press("See what is needed");
    await settled(300);
    expect(get(".task-sheet")).toBeNull();
    expect(rang).toEqual(["reply-text"]);
    clear();
  }
});

const done = { attention: { kind: "review", label: "Ready for review", since: at }, ticket: { outcome: "done", desk: undefined } };
test.each([1280, 390])("Mark done stands in the chat only once the chat is there, also when it can't be loaded (width %p)", async (width) => {
  for (const broken of [false, true]) {
    let go = () => {};
    await board({ width, ...done, broken, hold: new Promise<void>((yes) => { go = yes; }) });
    get(".sortable-card .card")!.click();
    await wait(() => get(".panel-main .chat-log"), 10_000);
    await settled(50);
    expect(get(".chat-log")!.textContent).toContain("Loading the conversation");
    expect(!!get(".chat-log .ticket-review")).toBe(false);
    go();
    await wait(() => get(broken ? ".load-error" : ".chat-log [data-entry]"), 10_000);
    expect(get(".chat-log .ticket-review")).not.toBeNull();
    clear();
  }
});
