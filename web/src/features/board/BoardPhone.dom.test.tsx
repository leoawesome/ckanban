import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import type { Status, Ticket } from "../../lib/api";

GlobalRegistrator.register({ width: 390, height: 844 });
afterAll(() => GlobalRegistrator.unregister());
const { createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { flushSync } = await import("react-dom");
const { Board } = await import("./Board");
const { settled, until } = await import("../../lib/pageWait");

let root: ReturnType<typeof createRoot>;
/** A board of its own per test: the page remembers the open tile while it is on one board. */
let board = 0;
/** Each scroll the board asked for: what it brought into view, and how many Done cards the page had by then. */
let scrolls: { el: Element; block?: string; cards: number }[];
const original = Element.prototype.scrollIntoView;
beforeEach(() => {
  scrolls = [];
  board++;
  Element.prototype.scrollIntoView = function (this: Element, how?: boolean | ScrollIntoViewOptions) {
    scrolls.push({ el: this, block: typeof how === "object" ? how.block : undefined, cards: document.querySelectorAll(".column.col-done .sortable-card").length });
  };
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => {
  root.unmount();
  document.body.innerHTML = "";
  Element.prototype.scrollIntoView = original;
});

const cards = (status: Status, n: number) => Array.from({ length: n }, (_, i) =>
  ({ status, order: i, id: `${status}${i}`, title: `${status} ${i}`, body: "", createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z" } as Ticket));
/** The board as the phone shows it; Done's cards load only once its list is open. */
function show(done: number, more: number, loading = false) {
  flushSync(() => root.render(createElement(Board, {
    slug: `b${board}`,
    tickets: [...cards("review", 12), ...cards("backlog", 3), ...cards("done", done)], collapsed: new Set<Status>(), temporary: null,
    setTemporary() {}, onCollapse() {}, onOpen() {}, onAdd() {}, onMove() {}, done: { more, loading, loadMore() {} },
  })));
}
const tile = (id: string) => document.querySelector<HTMLButtonElement>(`.bento-mini.col-${id}`)!;
const tap = (id: string) => flushSync(() => tile(id).click());
const row = () => document.querySelector(".bento-minis");

test("tapping Done brings its list into view at once, and again when its first cards are there", async () => {
  show(0, 40);
  await settled();
  expect(scrolls).toEqual([]);
  tap("done");
  await settled();
  // The tiles go to the top of the screen, so the list starts right under them and a second tap can close it.
  expect(scrolls.map((s) => [s.el === row(), s.block, s.cards])).toEqual([[true, "start", 0]]);
  show(0, 40, true);
  show(20, 20);
  await settled();
  expect(scrolls.at(-1)).toMatchObject({ block: "start", cards: 20 });
  // Later pages and board updates leave the page where the user is.
  const n = scrolls.length;
  show(20, 20, true);
  show(40, 0);
  await settled();
  expect(scrolls.length).toBe(n);
});

test("tapping Done again closes it without another scroll, also before its cards came", async () => {
  show(0, 40);
  tap("done");
  await settled();
  const n = scrolls.length;
  tap("done");
  show(20, 20);
  await settled();
  expect(document.querySelector(".column.col-done")).toBeNull();
  expect(scrolls.length).toBe(n);
});

test("a finger that scrolls before Done's cards came keeps the page", async () => {
  show(0, 40);
  tap("done");
  await settled();
  const n = scrolls.length;
  flushSync(() => { document.querySelector(".board")!.dispatchEvent(new Event("touchmove", { bubbles: true })); });
  show(20, 20);
  await settled();
  expect(scrolls.length).toBe(n);
});

test("Backlog opens in view the same way, once", async () => {
  show(0, 40);
  tap("backlog");
  await settled();
  show(0, 41);
  await settled();
  expect(scrolls.map((s) => [s.el === row(), s.block])).toEqual([[true, "start"]]);
});

test("on a phone the Tracking row sits under In Progress and above the count tiles", () => {
  const tickets = [...cards("review", 1), { ...cards("planning", 1)[0], tracking: { on: true, since: "2026-12-01T00:00:00.000Z" } } as Ticket];
  flushSync(() => root.render(createElement(Board, {
    slug: `b${board}`, tickets, collapsed: new Set<Status>(), temporary: null, setTemporary() {}, onCollapse() {}, onOpen() {}, onAdd() {}, onMove() {},
  })));
  const places = [...document.querySelector(".board")!.children].map((c) => /col-\w+|bento-minis/.exec(c.className)![0]);
  expect(places).toEqual(["col-review", "col-in_progress", "col-tracking", "bento-minis"]);
  expect(tile("planning").textContent).toContain("0");
});

test("a card picked up by a long press keeps the page from scrolling under the finger, else the phone ends the drag", async () => {
  show(0, 0);
  const el = document.querySelector<HTMLElement>(".col-review .sortable-card")!;
  const swipe = () => { const e = new Event("touchmove", { bubbles: true, cancelable: true }); el.dispatchEvent(e); return e.defaultPrevented; };
  expect(swipe()).toBe(false);
  flushSync(() => { el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, isPrimary: true, button: 0, clientX: 5, clientY: 5 })); });
  await until(() => document.querySelector(".board.dragging"));
  expect(swipe()).toBe(true);
  flushSync(() => { document.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, isPrimary: true, clientX: 5, clientY: 5 })); });
  await until(() => !document.querySelector(".board.dragging"));
  expect(swipe()).toBe(false);
});

test("the Planning tile says in words how many cards wait for you, and nothing when none does", () => {
  const draw = (...waits: boolean[]) => flushSync(() => root.render(createElement(Board, {
    slug: `b${board}`, collapsed: new Set<Status>(), temporary: null, setTemporary() {}, onCollapse() {}, onOpen() {}, onAdd() {}, onMove() {},
    tickets: cards("planning", waits.length).map((t, i) => (waits[i] ? { ...t, running: true, attention: { kind: "questions", label: "Send to Ann?", since: "" } } as unknown as Ticket : t)),
  })));
  draw(false, false);
  expect(tile("planning").textContent).toBe("2Planning");
  expect(tile("planning").getAttribute("aria-label")).toBe("Planning, 2");
  draw(true, false);
  expect(tile("planning").textContent).toBe("2Planning1 waits for you");
  expect(tile("planning").getAttribute("aria-label")).toBe("Planning, 2, 1 waits for you");
  draw(true, true);
  expect(tile("planning").querySelector(".tile-waits")!.textContent).toBe("2 wait for you");
});

test("the tile that takes the drop is lit, also over one of its cards; nothing lit, nothing happens", async () => {
  const moves: unknown[][] = [];
  flushSync(() => root.render(createElement(Board, {
    slug: `b${board}`, tickets: [...cards("in_progress", 1), ...cards("backlog", 2)], collapsed: new Set<Status>(), temporary: null, setTemporary() {}, onCollapse() {}, onOpen() {}, onAdd() {},
    onMove: (...m: unknown[]) => { moves.push(m); },
  })));
  // dnd-kit swallows clicks for a moment after a drag (the test above): tap until the list is open.
  await until(() => document.querySelector(".column.col-backlog") || void tap("backlog"));
  // The page as laid out: the top bar covers the first 56px, In Progress (with its card) reaches up behind it, Backlog's list is far below.
  const at = (el: Element): [number, number] =>
    el.closest(".col-in_progress") ? (el.matches(".sortable-card") ? [20, 180] : [0, 200]) : el.closest(".column.col-backlog") ? (el.matches(".sortable-card") ? [450, 500] : [400, 600]) : [2000, 2010];
  const measure = Element.prototype.getBoundingClientRect;
  Element.prototype.getBoundingClientRect = function (this: Element) { const [t, b] = at(this); return new DOMRect(0, t, 390, b - t); };
  const seen = document.elementsFromPoint;
  document.elementsFromPoint = (_x: number, y: number) => (y < 56 ? [document.body] : [document.querySelector(".board")!]);
  const send = (type: string, y: number, el: EventTarget = document) => flushSync(() => { el.dispatchEvent(new PointerEvent(type, { bubbles: true, isPrimary: true, button: 0, clientX: 100, clientY: y })); });
  const lit = () => [...document.querySelectorAll(".board .over")].map((e) => /col-\w+/.exec(e.className)![0]);
  const pick = async () => {
    send("pointerdown", 470, document.querySelector(".column.col-backlog .sortable-card")!);
    await until(() => document.querySelector(".board.dragging"));
  };
  const letGo = async (y: number) => { send("pointerup", y); await until(() => !document.querySelector(".board.dragging")); };
  try {
    await pick();
    send("pointermove", 100);
    await until(() => lit().length === 1 && lit()[0] === "col-in_progress");
    // On up to the top bar: In Progress lies behind it, and lets go.
    send("pointermove", 30);
    await until(() => lit().length === 0);
    await letGo(30);
    expect(moves).toEqual([]);
    await pick();
    send("pointermove", 300);
    await until(() => lit().length === 0);
    await letGo(300);
    expect(moves).toEqual([]);
    await pick();
    send("pointermove", 100);
    await until(() => lit().length === 1 && lit()[0] === "col-in_progress");
    await letGo(100);
    expect(moves.map((m) => m.slice(0, 2))).toEqual([["backlog0", "ready"]]);
  } finally {
    Element.prototype.getBoundingClientRect = measure;
    document.elementsFromPoint = seen;
  }
});
