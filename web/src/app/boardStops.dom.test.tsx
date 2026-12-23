import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, test } from "bun:test";
import { settled, until as wait } from "../lib/pageWait";

GlobalRegistrator.register({ url: "http://localhost:4000/#/east" });
afterAll(() => GlobalRegistrator.unregister());
Object.assign(globalThis, { EventSource: class { addEventListener() {} close() {} } });
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
const { createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { App } = await import("./App");

const get = (s: string) => document.querySelector<HTMLElement>(s);
/** Where the keyboard is: a card's ticket id, "Tracking", "See all" or the element's tag. */
const at = () => {
  const el = document.activeElement as HTMLElement;
  return el.dataset.ticket ?? (el.matches(".track-head") ? "Tracking" : el.matches(".tile-more") ? "See all" : el.tagName);
};
/** A key press where the keyboard is, as the browser sends it: Enter and Space also click a focused button. */
const press = (key: string) => {
  const on = document.activeElement ?? document.body;
  const e = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
  on.dispatchEvent(e);
  if (!e.defaultPrevented && (key === "Enter" || key === " ") && on instanceof HTMLButtonElement) on.click();
  return e;
};
const keys = (...list: string[]) => list.map((k) => { press(k); return at(); });

const now = new Date().toISOString();
const ticket = (id: string, status: string, over = {}) => ({ id, title: id, status, order: 1, tags: [], createdAt: now, updatedAt: now, body: "", ...over });
const working = (id: string) => ticket(id, "in_progress", { running: true, runStartedAt: now, lastActivityAt: now });
const tracked = (id: string) => ticket(id, "planning", { tracking: { on: true, since: now } });
const done = Array.from({ length: 8 }, (_, i) => ticket(`d${i + 1}`, "done", { order: i }));

const original = globalThis.fetch;
let root: ReturnType<typeof createRoot> | undefined;
async function open(...tickets: ReturnType<typeof ticket>[]) {
  localStorage.clear();
  history.replaceState(null, "", "#/east");
  globalThis.fetch = (async (path: string) => {
    const url = new URL(path, location.href).pathname;
    if (url === "/api/profiles") return Response.json([{ slug: "east", name: "east", path: "/east" }]);
    if (url === "/api/profiles/east/tickets") return Response.json({ tickets, doneTotal: tickets.filter((t) => t.status === "done").length });
    return new Promise(() => {});
  }) as unknown as typeof fetch;
  root = createRoot(document.body.appendChild(document.createElement("div")));
  root.render(createElement(App));
  await wait(() => get(".board .sortable-card, .track-head"));
}
afterEach(() => {
  root?.unmount();
  document.body.innerHTML = "";
  globalThis.fetch = original;
});

test("Down past the last In progress card, queued ones included, reaches Tracking; Up goes back", async () => {
  await open(working("w1"), ticket("q1", "ready"), tracked("t1"));
  expect(keys("ArrowDown", "ArrowDown", "ArrowDown", "ArrowDown", "ArrowUp")).toEqual(["w1", "q1", "Tracking", "Tracking", "q1"]);
  expect(keys("j", "k")).toEqual(["Tracking", "q1"]);
});

test("Enter opens and folds Tracking with the keyboard still on it; Down and Up go through its cards", async () => {
  await open(working("w1"), tracked("t1"), tracked("t2"));
  keys("ArrowDown", "ArrowDown", "Enter");
  await wait(() => get(".col-tracking .sortable-card"));
  expect(at()).toBe("Tracking");
  expect(keys("ArrowDown", "ArrowDown", "ArrowUp", "ArrowUp", "ArrowUp")).toEqual(["t1", "t2", "t1", "Tracking", "w1"]);
  keys("ArrowDown", " ");
  await wait(() => !get(".col-tracking .sortable-card"));
  expect(at()).toBe("Tracking");
});

test("Left and Right treat In progress and Tracking as one column", async () => {
  await open(working("w1"), tracked("t1"), ...done);
  expect(keys("ArrowDown", "ArrowRight", "ArrowLeft", "l", "h")).toEqual(["w1", "d1", "w1", "d1", "w1"]);
  expect(keys("ArrowDown", "ArrowRight", "ArrowLeft")).toEqual(["Tracking", "d2", "Tracking"]);
});

test("with In progress empty Tracking is that column's stop, but the first press still picks a card", async () => {
  await open(tracked("t1"), ...done);
  expect(keys("ArrowDown", "ArrowLeft", "ArrowRight")).toEqual(["d1", "Tracking", "d1"]);
});

test("a board with only folded Tracking: the first press reaches it", async () => {
  await open(tracked("t1"));
  expect(keys("ArrowDown")).toEqual(["Tracking"]);
});

test("Down past the last Done card reaches See all; Enter opens the list on the first new card", async () => {
  await open(...done);
  expect(keys("ArrowDown", "j", "j", "j", "j", "j", "k", "j")).toEqual(["d1", "d2", "d3", "d4", "d5", "See all", "d5", "See all"]);
  press("Enter");
  await wait(() => !get(".tile-more"));
  expect(at()).toBe("d6");
  expect(keys("ArrowDown", "ArrowUp", "ArrowUp")).toEqual(["d7", "d6", "d5"]);
});

test("arrows on another focused button stay with that button", async () => {
  await open(working("w1"), tracked("t1"));
  const other = get(".col-in_progress .column-collapse")!;
  other.focus();
  expect(press("ArrowDown").defaultPrevented).toBe(false);
  expect(document.activeElement).toBe(other);
});

test("the shortcuts window says the arrows also reach Tracking and See all", async () => {
  await open(working("w1"));
  press("?");
  await wait(() => get(".shortcuts"));
  expect(get(".shortcuts")!.textContent).toContain("Select a card, Tracking or Done's \"See all\"");
  await settled();
});
