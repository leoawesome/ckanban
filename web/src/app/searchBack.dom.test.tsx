// The phone's Back closes the search as its Done does: the words stay, and a ticket opened from the results comes back to them.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { settled, until as wait } from "../lib/pageWait";

GlobalRegistrator.register({ url: "http://localhost:4000/#/east" });
afterAll(() => GlobalRegistrator.unregister());
Object.assign(globalThis, { EventSource: class { addEventListener() {} close() {} } });
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
const { createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { App } = await import("./App");

const get = <T extends HTMLElement = HTMLElement>(s: string) => document.querySelector<T>(s);
const box = () => get<HTMLInputElement>(".search input");
const back = async () => { history.back(); await settled(30); };
const original = globalThis.fetch;
let root: ReturnType<typeof createRoot>;
beforeEach(async () => {
  window.happyDOM.setInnerWidth(390);
  const day = new Date().toISOString();
  const ticket = { id: "t_one", title: "Opal", status: "review", tags: [], createdAt: day, updatedAt: day, body: "" };
  globalThis.fetch = (async (path: string) => {
    const url = new URL(path, location.href);
    if (url.pathname === "/api/profiles") return Response.json([{ slug: "east", name: "east", path: "/east" }]);
    if (url.pathname.endsWith("/tickets")) return Response.json({ tickets: [ticket], doneTotal: 0 });
    return new Promise(() => {});
  }) as unknown as typeof fetch;
  root = createRoot(document.body.appendChild(document.createElement("div")));
  root.render(createElement(App));
  await wait(() => get(".card"));
  get(".board-search-btn")!.click();
  await wait(box);
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(box(), "Opal");
  box()!.dispatchEvent(new Event("input", { bubbles: true }));
  await settled(30);
});
afterEach(() => { root.unmount(); document.body.innerHTML = ""; globalThis.fetch = original; });

test("Back closes the search and keeps its words", async () => {
  await back();
  expect(!!box()).toBe(false);
  expect(get(".board-search-btn .topbar-dot")).toBeTruthy();
  get(".board-search-btn")!.click();
  await wait(box);
  expect(box()!.value).toBe("Opal");
  // Done takes its Back step away again.
  [...document.querySelectorAll<HTMLElement>(".board-search-done")].find((b) => b.textContent === "Done")!.click();
  await settled(30);
  expect(!!box()).toBe(false);
  expect((history.state as { ckLayers?: string[] } | null)?.ckLayers ?? []).toEqual([]);
});

test("Back from a ticket opened in the results returns to them; the next Back closes the search", async () => {
  get(".card")!.click();
  await wait(() => location.hash.includes("t_one"));
  await settled(30);
  await back();
  expect(location.hash).toBe("#/east");
  expect(box()!.value).toBe("Opal");
  await back();
  expect(!!box()).toBe(false);
});

test("a page opened over the search ends it: one Back returns to the board, without the search", async () => {
  [...document.querySelectorAll<HTMLElement>(".phone-nav button")].find((b) => b.textContent!.includes("Inbox"))!.click();
  await wait(() => get(".phone-inbox"));
  await settled(30);
  await back();
  expect(!!get(".phone-inbox")).toBe(false);
  expect(!!box()).toBe(false);
  expect((history.state as { ckLayers?: string[] } | null)?.ckLayers ?? []).toEqual([]);
});
