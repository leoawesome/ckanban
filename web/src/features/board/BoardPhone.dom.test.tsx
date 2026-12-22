import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import type { Status, Ticket } from "../../lib/api";

GlobalRegistrator.register({ width: 390, height: 844 });
afterAll(() => GlobalRegistrator.unregister());
const { createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { flushSync } = await import("react-dom");
const { Board } = await import("./Board");
const { settled } = await import("../../lib/pageWait");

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
