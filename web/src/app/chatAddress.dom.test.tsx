// The Chat page's address: a reload, a typed address, Back and Forward keep the teammate and the ticket beside the chat.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { settled, until as wait } from "../lib/pageWait";

GlobalRegistrator.register({ url: "http://localhost:4000/#/east" });
afterAll(() => GlobalRegistrator.unregister());
Object.assign(globalThis, { EventSource: class { addEventListener() {} close() {} } });
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
// Browsers say hashchange only when a step lands on another address, never for the page's own push and replace; happy-dom
// says it every time, which hid an address that waited for one.
let known = location.hash;
for (const name of ["pushState", "replaceState"] as const) {
  const real = history[name].bind(history);
  history[name] = (state, unused, url) => { quiet = true; try { real(state, unused, url); } finally { quiet = false; known = location.hash; } };
}
let quiet = false;
window.addEventListener("hashchange", (e) => { if (quiet || location.hash === known) e.stopImmediatePropagation(); known = location.hash; });
const { createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { resetBackEntries } = await import("./backEntry");
const { App } = await import("./App");
/** An address typed or clicked, as browsers do it (happy-dom adds no entry and sends no popstate). */
const typed = (hash: string) => {
  const oldURL = location.href;
  history.pushState(null, "", hash);
  known = "";
  window.dispatchEvent(new PopStateEvent("popstate", { state: null }));
  window.dispatchEvent(new HashChangeEvent("hashchange", { oldURL, newURL: location.href }));
};

const PIP = "a".repeat(32), MOSS = "b".repeat(32);
const at = new Date().toISOString();
const ticket = { id: "t_one", title: "Opal", status: "review", tags: [], createdAt: at, updatedAt: at, body: "" };
const named = { board: "west", boardName: "west", id: "t_two", title: "Garnet", state: "asks", status: "review", label: "Needs your answer", ask: "Red or blue?", who: PIP, at, by: PIP };
const mate = (bot: string, label: string, main: boolean) => ({ bot, handle: label.toLowerCase(), label, does: "", main, running: false, last: { at, from: "teammate", text: "Hello" }, fresh: 0 });
let on = true;
/** How late the chats come (ms): the page has written its address by then, so the ticket's own entry gets the same one. */
let late = 0;

const get = (s: string) => document.querySelector<HTMLElement>(s);
const chatWith = () => get(".chatp-chat")?.getAttribute("aria-label") ?? null;
const beside = () => get(".tk.cur .tk-title")?.textContent ?? null;
const press = (key: string) => document.body.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
const shows = (label: string | null) => wait(() => chatWith() === (label && `Chat with ${label}`), 3000, `the chat with ${label}, not ${chatWith()} at ${location.hash}`);
const address = (hash: string) => wait(() => location.hash === hash, 3000, `${hash}, not ${location.hash}`);

const original = globalThis.fetch;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  on = true;
  late = 0;
  resetBackEntries();
  localStorage.clear();
  window.happyDOM.setInnerWidth(1440);
  globalThis.fetch = (async (path: string) => {
    const url = new URL(path, location.href);
    if (url.pathname === "/api/profiles") return Response.json(["east", "west"].map((slug) => ({ slug, name: slug, path: `/${slug}` })));
    if (url.pathname === "/api/chat-page" && late) await new Promise((done) => setTimeout(done, late));
    if (url.pathname === "/api/chat-page") return Response.json({ on, home: "east", homeName: "east", chats: on ? [mate(PIP, "Pip", true), mate(MOSS, "Moss", false)] : [], fresh: 0 });
    if (url.pathname.startsWith("/api/chat-page/chats/")) return Response.json({ bot: url.pathname.split("/")[4], home: "east", chat: null, older: null, tickets: { "west/t_two": named },
      entries: [{ uuid: "r1", at, kind: "reply", text: "On it.", tickets: [{ board: "west", ticketId: "t_two", title: "Garnet" }], saved: null }] });
    if (url.pathname === "/api/chat-page/tickets") return Response.json({ tickets: [named] });
    if (url.pathname.endsWith("/tickets")) return Response.json({ tickets: [ticket], doneTotal: 0 });
    return new Promise(() => {});
  }) as unknown as typeof fetch;
});
const start = async (hash: string) => {
  history.pushState(null, "", hash);
  root = createRoot(document.body.appendChild(document.createElement("div")));
  root.render(createElement(App));
  await wait(() => get(".sortable-card, .card, .chatp-chat"));
  await settled(30);
};
afterEach(() => { root.unmount(); document.body.innerHTML = ""; globalThis.fetch = original; });

test("opened on its address, the page shows that teammate and ticket; Back closes the ticket, then the page", async () => {
  await start(`#/~chat/${MOSS}/west/t_two`);
  await shows("Moss");
  await wait(() => beside() === "Garnet", 3000, "Garnet beside the chat");
  // It is about all boards: no bar with the name of one.
  expect(get(".topbar")).toBeNull();
  history.back();
  await wait(() => !beside());
  await address(`#/~chat/${MOSS}`);
  history.back();
  await shows(null);
  expect(location.hash).not.toContain("~chat");
  history.forward();
  await shows("Moss");
});

test("an address typed while a ticket stands beside the chat opens that chat", async () => {
  late = 80;
  await start(`#/~chat/${PIP}/west/t_two`);
  await wait(() => beside() === "Garnet", 3000, "Garnet beside the chat");
  typed(`#/~chat/${MOSS}`);
  await shows("Moss");
  await address(`#/~chat/${MOSS}`);
  expect(beside()).toBeNull();
  history.back();
  await shows(null);
  expect(location.hash).not.toContain("~chat");
});

test("G then H opens the page and Back returns to the board; while it is off the key and the address do nothing", async () => {
  await start("#/east");
  await wait(() => [...document.querySelectorAll(".dock button")].some((b) => b.textContent?.includes("Chat")));
  press("g"); press("h");
  await shows("Pip");
  await address("#/~chat");
  history.back();
  await shows(null);
  root.unmount();
  document.body.innerHTML = "";
  on = false;
  await start("#/east");
  press("g"); press("h");
  await settled(50);
  expect(chatWith()).toBeNull();
  typed("#/~chat");
  await settled(100);
  expect(chatWith()).toBeNull();
  await address("#/east");
});

const chatRouteNow = () => location.hash.includes("~chat");
for (const width of [1440, 390]) test(`${width}: a tapped reminder with the page off lands on the board, in an app that starts and in an open one`, async () => {
  window.happyDOM.setInnerWidth(width);
  on = false;
  late = 80;
  await start(`#/~chat/${PIP}`);
  await wait(() => !chatRouteNow() && get(".sortable-card, .card")?.textContent?.includes("Opal"));
  expect([chatWith(), !!get(".chatp, .chat-page")]).toEqual([null, false]);
  typed(`#/~chat/${PIP}`);
  await settled(100);
  await wait(() => !chatRouteNow());
  expect([!!get(".chatp, .chat-page"), !!get(".sortable-card, .card")]).toEqual([false, true]);
});
