// A finished feature with one task left over: the board's first load brings the main ticket and that task only. Opening
// one of them brings the rest of the family, and a later reload keeps it.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { settled, until } from "../lib/pageWait";

GlobalRegistrator.register({ url: "http://localhost:4000/#/east" });
afterAll(() => GlobalRegistrator.unregister());
/** The page's live line, which the test drops and brings back. */
let live: { onerror?: () => void; onopen?: () => void };
Object.assign(globalThis, { EventSource: class { constructor() { live = this; } addEventListener() {} close() {} } });
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
const { createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { App } = await import("./App");
const { showTicket } = await import("../lib/api");

const at = "2026-12-25T08:30:00.000Z";
const ticket = (id: string, title: string, status: string, more: object = {}) =>
  ({ id, title, status, tags: [], needs: [], createdAt: at, updatedAt: at, body: "", order: 1, desk: { who: "claude", state: "done" }, ...more });
const task = (id: string, title: string, status: string, more: object = {}) => ticket(id, title, status, { tool: true, parentId: "t_main", ...more });
let all: ReturnType<typeof ticket>[] = [];
/** The ids each scope=ids and scope=board request asked for. */
let byIds: string[] = [], boards: string[] = [];
/** Holds back the answer to scope=ids until it settles. */
let hold: Promise<unknown> | null = null;
/** As the server answers: ids bring whole families; the board brings unfinished tickets, what is above and under them. */
const family = () => all;
function first() {
  const main = all.find((t) => t.id === "t_main")!;
  return main.status !== "done" ? all : all.filter((t) => t.status !== "done" || t.id === "t_main");
}
const original = globalThis.fetch;
let root: ReturnType<typeof createRoot> | null = null;
const clear = () => {
  root?.unmount();
  root = null;
  document.body.innerHTML = "";
  localStorage.clear();
  byIds = []; boards = []; hold = null;
};
beforeEach(() => {
  clear();
  all = [ticket("t_main", "Shop", "done", { main: true }), task("t_one", "First part", "done"), task("t_two", "Second part", "done"),
    task("t_left", "Left over", "backlog", { dependsOn: ["t_one"] }), task("t_three", "Third part", "done")];
  globalThis.fetch = (async (path: string) => {
    const url = new URL(path, location.href);
    if (url.pathname === "/api/profiles") return Response.json([{ slug: "east", name: "East", path: "/east" }]);
    if (url.pathname === "/api/profiles/east/tickets") {
      const ids = url.searchParams.get("ids");
      if (url.searchParams.get("scope") === "ids") { byIds.push(ids!); await hold; return Response.json({ tickets: family(), doneTotal: 1 }); }
      boards.push(ids ?? "");
      return Response.json({ tickets: ids ? family() : first(), doneTotal: 1 });
    }
    if (url.pathname.endsWith("/conversation")) return Response.json({ entries: [], start: 0 });
    if (/\/(files|outputs)$/.test(url.pathname) || url.pathname === "/api/inbox") return Response.json([]);
    return new Promise(() => {});
  }) as unknown as typeof fetch;
});
afterEach(() => { clear(); globalThis.fetch = original; });

const open = (hash: string) => {
  history.replaceState(null, "", hash);
  root = createRoot(document.body.appendChild(document.createElement("div")));
  root.render(createElement(App));
};
const panel = () => document.querySelector<HTMLElement>("aside.panel");
/** The count on the open ticket's Tasks tab ("3/4": finished of all). */
const tasksCounted = (n: string) =>
  until(() => [...document.querySelectorAll<HTMLElement>("aside.panel [role=tab]")].some((b) => b.textContent === `Tasks${n}`), 3000, `Tasks ${n}`);

test("opening the left over task brings its brothers, and a reload keeps them", async () => {
  open("#/east/t_left");
  await until(() => panel()?.textContent!.includes("Left over"));
  await until(() => byIds.length === 1, 3000, "the family asked for");
  expect(byIds).toEqual(["t_left"]);
  // Coming back to the page loads the board again: it asks for the family along with it.
  const before = boards.length;
  live.onerror!();
  live.onopen!();
  await until(() => boards.length > before, 3000, "the board loaded again");
  expect(boards.at(-1)).toContain("t_one");
  await settled(20);
  // The task it waits for is a finished brother.
  document.querySelector<HTMLElement>("aside.panel .view-details")!.click();
  await until(() => [...document.querySelectorAll("aside.panel .dep-list")].some((d) => d.textContent === "First part"), 3000, "Waits for First part");
  location.hash = "#/east/t_main";
  await until(() => panel()?.textContent!.includes("Shop"));
  await tasksCounted("3/4");
});

test("a finished feature that goes back to work while the board is open shows all its tasks when opened", async () => {
  open("#/east");
  await until(() => document.body.textContent!.includes("Left over") || boards.length > 0);
  await settled(20);
  expect(byIds).toEqual([]);
  all = all.map((t) => (t.id === "t_main" ? { ...t, status: "review", updatedAt: "2026-12-25T09:00:00.000Z" } : t));
  showTicket("east", all[0] as never);
  await settled(20);
  location.hash = "#/east/t_main";
  await until(() => panel()?.textContent!.includes("Shop"));
  await until(() => byIds.length === 1, 3000, "the family asked for");
  await tasksCounted("3/4");
});

test("an unfinished feature came whole: opening its tasks asks for nothing more", async () => {
  all = all.map((t) => (t.id === "t_main" ? { ...t, status: "review" } : t));
  open("#/east/t_left");
  await until(() => panel()?.textContent!.includes("Left over"));
  await settled(50);
  expect(byIds).toEqual([]);
});

test("while its brothers are on their way, a left over task doesn't call what it waits for missing", async () => {
  const wait = Promise.withResolvers<void>();
  hold = wait.promise;
  open("#/east/t_left");
  await until(() => byIds.length === 1, 3000, "the family asked for");
  document.querySelector<HTMLElement>("aside.panel .view-details")!.click();
  const waits = () => [...document.querySelectorAll("aside.panel .field-row")].find((r) => r.textContent!.startsWith("Waits for"))?.textContent;
  await until(() => !!waits(), 3000, "the Waits for row");
  expect(waits()).toBe("Waits forNot loaded yet");
  wait.resolve();
  await until(() => waits() === "Waits forFirst part", 3000, "Waits for First part");
});
