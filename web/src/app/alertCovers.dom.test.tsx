// A tapped alert is never hidden: what was opened to pick something closes for it, and Back returns to the page the user
// was on, with no Back that does nothing.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { settled, until as wait } from "../lib/pageWait";

GlobalRegistrator.register({ url: "http://localhost:4000/#/east" });
afterAll(() => GlobalRegistrator.unregister());
Object.assign(globalThis, { EventSource: class { addEventListener() {} close() {} }, WebSocket: class { send() {} close() {} } });
// As in a browser: a new hash is an entry without a state, and both events follow (happy-dom copies the state).
const { get: hashOf } = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(location), "hash")!;
Object.defineProperty(location, "hash", { configurable: true, get: () => hashOf!.call(location), set(hash: string) {
  const oldURL = location.href;
  if (hash === location.hash) return;
  history.pushState(null, "", hash);
  window.dispatchEvent(new PopStateEvent("popstate", { state: null }));
  window.dispatchEvent(new HashChangeEvent("hashchange", { oldURL, newURL: location.href }));
} });
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
const { createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { openAlert } = await import("../features/helper/push");
const { App } = await import("./App");

const get = <T extends HTMLElement = HTMLElement>(s: string) => document.querySelector<T>(s);
const button = (words: string, on = "button") => [...document.querySelectorAll<HTMLElement>(on)].find((b) => b.textContent!.trim().startsWith(words) || b.getAttribute("aria-label")?.startsWith(words));
const layers = () => (history.state as { ckLayers?: string[] } | null)?.ckLayers ?? [];
const back = async () => { history.back(); await settled(60); };
const tapAlert = async (hash: string) => { openAlert(hash); await settled(60); };
const MESSAGE = "#/~messages/m1", TICKET = "#/east/t_onyx";
/** What the alert opened, on screen: its message page or its ticket. */
const alertShown = (hash: string) => location.hash === hash && !!get(hash === MESSAGE ? ".messages-page" : "aside.panel");

const original = globalThis.fetch;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  history.pushState(null, "", "#/east");
  const day = new Date().toISOString();
  const tickets = ["Opal", "Onyx"].map((title) => ({ id: `t_${title.toLowerCase()}`, title, status: "review", tags: [], createdAt: day, updatedAt: day, body: "" }));
  globalThis.fetch = (async (path: string) => {
    const url = new URL(path, location.href);
    if (url.pathname === "/api/profiles") return Response.json(["east", "west"].map((slug) => ({ slug, name: slug, path: `/${slug}` })));
    if (/profiles\/\w+\/tickets$/.test(url.pathname)) return Response.json({ tickets, doneTotal: 0 });
    return new Promise(() => {});
  }) as unknown as typeof fetch;
});
afterEach(() => { root.unmount(); document.body.innerHTML = ""; globalThis.fetch = original; });
const start = async (width: number) => {
  window.happyDOM.setInnerWidth(width);
  root = createRoot(document.body.appendChild(document.createElement("div")));
  root.render(createElement(App));
  await wait(() => get(".sortable-card, .card"));
};
const key = (k: string, more = {}) => document.body.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...more }));
const menu = async () => { button("Menu", ".phone-nav button")!.click(); await wait(() => get(".phone-menu")); };
const panel = async (name: string) => {
  await menu();
  button(name, ".phone-menu .sheet-item")!.click();
  await wait(() => get(PANEL) && !get(".phone-menu"));
};
const PANEL = ".phone-panels";
const covers: [string, string, () => Promise<unknown>][] = [
  ["the Menu", ".phone-menu", menu],
  ["the board list", ".menu-sheet", async () => { get(".profile-select .select-trigger")!.click(); await wait(() => get(".menu-sheet")); }],
  ["the search over all boards", ".cmdbar", async () => { get(".board-search-btn")!.click(); (await wait(() => get(".board-search-done"))).click(); await wait(() => get(".cmdbar")); }],
  ["Terminal", PANEL, () => panel("Terminal")],
  ["Files", PANEL, () => panel("Files")],
];

for (const [name, cover, open] of covers) for (const hash of [MESSAGE, TICKET]) {
  test(`phone: ${name} closes for ${hash === MESSAGE ? "a message" : "a ticket"}'s alert, one Back is the board`, async () => {
    await start(390);
    await open();
    expect(!!get(cover)).toBe(true);
    await tapAlert(hash);
    expect([!!get(cover), alertShown(hash)]).toEqual([false, true]);
    await back();
    expect([location.hash, layers(), !!get(cover), !!get(".board")]).toEqual(["#/east", [], false, true]);
  });
}

test("phone: a ticket's alert over the Inbox keeps the Inbox under it", async () => {
  await start(390);
  button("Inbox", ".phone-nav button")!.click();
  await wait(() => get(".phone-inbox"));
  await tapAlert(TICKET);
  expect(alertShown(TICKET)).toBe(true);
  await back();
  expect([location.hash, !!get(".phone-inbox")]).toEqual(["#/east", true]);
  await back();
  expect([!!get(".phone-inbox"), !!get(".board"), layers()]).toEqual([false, true, []]);
});

test("phone: the Menu over the Inbox closes, and Back from the alert is the Inbox", async () => {
  await start(390);
  button("Inbox", ".phone-nav button")!.click();
  await wait(() => get(".phone-inbox"));
  await menu();
  await tapAlert(TICKET);
  expect([!!get(".phone-menu"), alertShown(TICKET)]).toEqual([false, true]);
  await back();
  expect(!!get(".phone-inbox")).toBe(true);
});

for (const hash of [MESSAGE, TICKET]) test(`computer: the ⌘K search closes for ${hash === MESSAGE ? "a message" : "a ticket"}'s alert`, async () => {
  await start(1280);
  key("k", { metaKey: true });
  await wait(() => get(".cmdbar"));
  await tapAlert(hash);
  expect([!!get(".cmdbar"), alertShown(hash)]).toEqual([false, true]);
  await back();
  expect([location.hash, !!get(".board")]).toEqual(["#/east", true]);
});

test("computer: an open dropdown stays as it was", async () => {
  await start(1280);
  get(".profile-select .select-trigger")!.click();
  await wait(() => get("[role=listbox]"));
  window.dispatchEvent(new Event("ckanban-alert-opens"));
  await settled(30);
  expect(!!get("[role=listbox]")).toBe(true);
});
