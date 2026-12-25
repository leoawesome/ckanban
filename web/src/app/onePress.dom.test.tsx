// One press or one click finishes one ticket: a held key counts once, a second click on Mark done leaves the next
// ticket alone, and key A shows a proposal without putting the keyboard on its button.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { settled, until as wait } from "../lib/pageWait";

GlobalRegistrator.register({ url: "http://localhost:4000/#/east" });
afterAll(() => GlobalRegistrator.unregister());
Object.assign(globalThis, { EventSource: class { addEventListener() {} close() {} } });
window.matchMedia = ((q: string) => ({ get matches() { return /^\(max-width: 720px\)$/.test(q) && innerWidth <= 720; }, addEventListener() {}, removeEventListener() {} })) as never;
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
const { createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { App } = await import("./App");
const { TagEditor } = await import("../features/board/Tags");
const { LEAVE_MS, SETTLE_MS } = await import("../hooks/useSafeClear");

const get = <T extends HTMLElement = HTMLElement>(s: string) => document.querySelector<T>(s);
const buttons = (within: string, words: string) => [...document.querySelectorAll<HTMLButtonElement>(`${within} button`)].filter((b) => b.textContent!.startsWith(words));
const at = "2026-12-25T08:30:00.000Z";
const review = (n: number, over: object = {}) => ({ id: `t_r${n}`, title: `Cake ${n}`, status: "review", order: n, tags: [], needs: [], createdAt: at, updatedAt: at, body: "", outcome: "done",
  desk: { who: "claude", state: "need" }, attention: { kind: "review", label: "Ready for review", since: at }, ...over });
const original = globalThis.fetch;
let root: ReturnType<typeof createRoot> | null = null;
let saves: [string, Record<string, unknown>][] = [], posted: string[] = [];
const clear = () => {
  root?.unmount();
  root = null;
  document.body.innerHTML = "";
  localStorage.clear();
  history.replaceState(null, "", "#/east");
  saves = []; posted = [];
};
beforeEach(clear);
// The page ignores a second click for a short time, read from performance.now(). A busy computer may need longer than
// that between two clicks of a test, so the test stops that clock before the first and lets it go for the later one.
let clock: { mockRestore(): void } | null = null;
const holdClock = () => { clock = spyOn(performance, "now").mockReturnValue(performance.now()); };
/** The time in which a second click is ignored is over. */
async function later() {
  clock?.mockRestore();
  clock = null;
  await Bun.sleep(LEAVE_MS + SETTLE_MS);
}
// The next test's first click is a new one.
afterEach(async () => { clear(); globalThis.fetch = original; await later(); });

async function board(tickets: Record<string, unknown>[], { width = 1280, entries = [] as object[] } = {}) {
  window.happyDOM.setInnerWidth(width);
  globalThis.fetch = (async (path: string, init?: RequestInit) => {
    const url = new URL(path, location.href).pathname;
    if (init?.method && init.method !== "GET") posted.push(url);
    if (url === "/api/profiles") return Response.json([{ slug: "east", name: "east", path: "/east" }]);
    if (url.endsWith("/tickets")) return Response.json({ tickets, doneTotal: 0 });
    const one = tickets.find((t) => url.endsWith(`/tickets/${t.id}`));
    if (one && init?.method && init.method !== "GET") {
      const { pinned, ...change } = JSON.parse(String(init.body));
      saves.push([String(one.id), pinned === undefined ? change : { pinned }]);
      Object.assign(one, change, pinned === undefined ? {} : { pinnedAt: pinned ? at : null });
      return Response.json({ ...one });
    }
    if (url.endsWith("/conversation")) return Response.json({ entries, start: 0 });
    if (/\/(files|outputs)$/.test(url)) return Response.json([]);
    return new Promise(() => {});
  }) as unknown as typeof fetch;
  root = createRoot(document.body.appendChild(document.createElement("div")));
  root.render(createElement(App));
  await wait(() => get(".sortable-card"));
}
const press = (key: string, repeat = false, more: object = {}) => (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { key, repeat, bubbles: true, cancelable: true, ...more }));
/** As a Mac sends it: one press, then repeats. */
async function hold(key: string, repeats = 6) {
  press(key);
  await settled(40);
  for (let i = 0; i < repeats; i++) { press(key, true); await settled(10); }
}
const finished = () => saves.filter(([, c]) => c.status === "done").map(([id]) => id);
const cards = (n: number, over?: object) => Array.from({ length: n }, (_, i) => review(i + 1, over));

test("a held D marks one ticket done, a second press the next; a held U takes back one", async () => {
  await board(cards(5));
  press("ArrowDown");
  await hold("d");
  expect(finished()).toHaveLength(1);
  press("d");
  await settled(60);
  expect(new Set(finished()).size).toBe(2);
  saves = [];
  await hold("u");
  expect(saves.map(([, c]) => c.status)).toEqual(["review"]);
  press("u");
  await settled(60);
  expect(saves.map(([, c]) => c.status)).toEqual(["review", "review"]);
});

test("a held P pins once, on a card and in an opened ticket; a held M opens nothing by itself; arrows and J still repeat", async () => {
  await board(cards(4));
  press("ArrowDown");
  const first = document.activeElement;
  press("j", true);
  expect(document.activeElement).not.toBe(first);
  press("ArrowUp", true);
  expect(document.activeElement === first).toBe(true);
  await hold("p");
  expect(saves.map(([, c]) => c)).toEqual([{ pinned: true }]);
  press("p");
  await settled(60);
  expect(saves.map(([, c]) => c)).toEqual([{ pinned: true }, { pinned: false }]);
  press("m", true);
  await settled(60);
  expect(get(".overlay")).toBeNull();
  saves = [];
  get(".sortable-card .card")!.click();
  await wait(() => get(".ticket-footer"));
  await hold("p");
  expect(saves.map(([, c]) => c)).toEqual([{ pinned: true }]);
  press("p");
  await settled(60);
  expect(saves).toHaveLength(2);
});

test.each([1280, 390])("a second click on a card's Mark done leaves the next card alone; a later one works (width %p)", async (width) => {
  await board(cards(4), { width });
  const done = () => buttons(".sortable-card", "Mark done")[0];
  holdClock();
  done().click();
  await settled(100);
  done().click();
  await settled(60);
  expect(finished()).toHaveLength(1);
  // The swallowed click doesn't open the card either.
  expect(get(".ticket-footer, .phone-who")).toBeNull();
  await later();
  done().click();
  await settled(60);
  expect(new Set(finished()).size).toBe(2);
});

test("Undo works at once after Mark done", async () => {
  await board(cards(3));
  buttons(".sortable-card", "Mark done")[0].click();
  (await wait(() => get(".toast .toast-action"))).click();
  await settled(60);
  expect(saves.map(([, c]) => c.status)).toEqual(["done", "review"]);
});

// Inside an opened ticket, which leads on to the next one or back to the board, the same message with Undo.
test.each([[1280, 2], [390, 2], [1280, 1]])("Mark done inside a ticket shows the message with Undo, which takes it back (width %p, %p tickets)", async (width, n) => {
  await board(cards(n, chat), { width, entries: said });
  // Messages of the test before live on in the module.
  for (const x of document.querySelectorAll<HTMLElement>(".toast [aria-label=Dismiss]")) x.click();
  await wait(() => !get(".toast"));
  get(".sortable-card .card")!.click();
  (await wait(() => buttons(".ticket-review", "Mark done")[0])).click();
  const undo = await wait(() => get(".toast .toast-action"), 3000);
  expect(document.querySelectorAll(".toast")).toHaveLength(1);
  expect(get(".toast")!.textContent).toContain("Shipped: Cake 1");
  undo.click();
  await settled(60);
  expect(saves).toEqual([["t_r1", { status: "done", sawStatus: "review" }], ["t_r1", { status: "review", order: 1 }]]);
});

test("Mark done inside a ticket that didn't reach the board says so, though the ticket has closed and the strip holds other errors back", async () => {
  const { boardDown } = await import("../lib/boardDown");
  await board(cards(1, chat), { entries: said });
  for (const x of document.querySelectorAll<HTMLElement>(".toast [aria-label=Dismiss]")) x.click();
  await wait(() => !get(".toast"));
  get(".sortable-card .card")!.click();
  const done = await wait(() => buttons(".ticket-review", "Mark done")[0]);
  globalThis.fetch = (async () => { throw new TypeError("Failed to fetch"); }) as unknown as typeof fetch;
  boardDown.suspect();
  try {
    done.click();
    await wait(() => get(".toast"), 3000);
    await wait(() => !get(".ticket-footer"), 3000);
    expect([...document.querySelectorAll(".toast-text")].map((t) => t.textContent)).toEqual(["Couldn't mark Cake 1 done: the board isn't answering."]);
    expect(buttons(".sortable-card", "Mark done")).toHaveLength(1);
  } finally {
    boardDown.answered();
  }
});

const said = [{ uuid: "u1", at, role: "user", kind: "text", text: "Bake" }, { uuid: "a1", at, role: "assistant", kind: "text", text: "Baked." }];
const chat = { sessionId: "s1", session: { lastMessage: { role: "assistant", text: "Baked.", at }, openQuestions: 0 } };
for (const [name, width, where, over] of [
  ["the side button", 1280, ".ticket-footer", {}],
  ["the button in the chat", 1280, ".ticket-review", {}],
  ["the phone's button in the chat", 390, ".ticket-review", {}],
  ["a task's button", 1280, ".ticket-review", { tool: true, showOnBoard: true, mainTicket: { id: "t_main", title: "Shop" } }],
] as const) {
  test(`in an opened ticket a second click on ${name} leaves the next ticket alone; a later one works`, async () => {
    await board(cards(4, { ...chat, ...over }), { width, entries: said });
    get(".sortable-card .card")!.click();
    const done = () => buttons(where, "Mark done")[0];
    await wait(done);
    holdClock();
    done().click();
    await settled(20);
    await wait(done);
    done().click();
    await settled(60);
    expect(finished()).toHaveLength(1);
    await later();
    done().click();
    await settled(60);
    expect(new Set(finished()).size).toBe(2);
  });
}

test("the next ticket's Start work, in the same place, doesn't take the second click either; a later one starts it", async () => {
  await board([review(1, chat), review(2, { ...chat, status: "planning", outcome: null, attention: { kind: "reply", label: "New reply", since: at } })], { entries: said });
  get(".sortable-card .card")!.click();
  const done = await wait(() => buttons(".ticket-footer", "Mark done")[0]);
  holdClock();
  done.click();
  const start = await wait(() => buttons(".ticket-footer", "Start work")[0]);
  start.click();
  await settled(60);
  expect(saves).toEqual([["t_r1", { status: "done", sawStatus: "review" }]]);
  await later();
  start.click();
  await settled(60);
  expect(saves[1]).toEqual(["t_r2", { status: "ready", sawStatus: "planning" }]);
});

test("a card's Answer that slides under the pointer doesn't take the second click either", async () => {
  await board([review(1), review(2, { attention: { kind: "reply", label: "New reply", since: at } })]);
  holdClock();
  buttons(".sortable-card", "Mark done")[0].click();
  await settled(40);
  const next = get(".sortable-card .card-act")!;
  expect(next.textContent).not.toBe("Mark done");
  next.click();
  await settled(60);
  expect(get(".ticket-footer")).toBeNull();
  await later();
  next.click();
  await wait(() => get(".ticket-footer"));
});

const ticketCard = { proposal: { title: "Sell gift cards", description: "Fixed amounts." } };
const mateCard = { teammate: { name: "baker", prompt: "Bakes cakes.", why: "You asked for one." } };
for (const [name, card, label] of [["a proposed ticket", ticketCard, "Proposed follow-up step"], ["a proposed teammate", mateCard, "Proposed teammate"]] as const) {
  test(`key A on ${name} puts the ring and the keyboard on the card, never on a button in it`, async () => {
    await board([review(1, { ...chat, attention: { kind: "proposal", label: "Review the proposal", since: at } })],
      { entries: [said[0], { ...said[1], ...card }] });
    get(".sortable-card .card")!.click();
    const box = await wait(() => get(".panel-main .proposal"));
    expect(box.textContent).toContain(label);
    press("a");
    await wait(() => box.classList.contains("attn-flash"));
    expect(document.activeElement === box).toBe(true);
    posted = [];
    press("Enter");
    await settled(60);
    expect(posted).toEqual([]);
  });
}

// What else looks like a proposal below the one that waits: an answered card, a snippet offer.
for (const [name, below] of [
  ["an answered teammate card", "teammate-card done"],
  ["a sent message's card", "send-card done"],
  ["a snippet offer", "snippet-offer"],
] as const) {
  test(`key A rings the waiting proposal, not ${name} below it`, async () => {
    await board([review(1, { ...chat, attention: { kind: "proposal", label: "Review the proposal", since: at } })], { entries: [said[0], { ...said[1], ...ticketCard }] });
    get(".sortable-card .card")!.click();
    const box = await wait(() => get(".panel-main .ticket-proposal"));
    const other = document.createElement("section");
    other.className = `proposal ${below}`;
    box.closest(".panel-main")!.append(other);
    press("a");
    await wait(() => get(".panel-main .attn-flash"));
    expect(box.classList.contains("attn-flash")).toBe(true);
  });
}

test("Backspace held in the tag field clears the word and keeps the tags; a new press takes one", async () => {
  const calls: string[][] = [];
  root = createRoot(document.body.appendChild(document.createElement("div")));
  root.render(createElement(TagEditor, { tags: ["a", "b", "c"], known: [], onChange: (t: string[]) => calls.push(t) } as never));
  (await wait(() => get(".tag-add"))).click();
  (await wait(() => get(".tag-input"))).focus();
  for (let i = 0; i < 4; i++) press("Backspace", true);
  await settled(20);
  expect(calls).toEqual([]);
  press("Backspace");
  await settled(20);
  expect(calls).toEqual([["a", "b"]]);
});
