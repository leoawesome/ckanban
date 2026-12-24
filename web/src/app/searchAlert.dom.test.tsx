// A tapped alert closes the phone's search first, so every Back after it does something; the words stay.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { settled, until as wait } from "../lib/pageWait";

GlobalRegistrator.register({ url: "http://localhost:4000/#/east" });
afterAll(() => GlobalRegistrator.unregister());
Object.assign(globalThis, { EventSource: class { addEventListener() {} close() {} } });
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
const { createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { afterBackSteps } = await import("./backEntry");
const { ALERT_OPENS } = await import("../features/helper/push");
const { hashMoved } = await import("../features/helper/helper");
const { openFromNotification } = await import("../features/chat/msgNav");
const { App } = await import("./App");

const get = <T extends HTMLElement = HTMLElement>(s: string) => document.querySelector<T>(s);
const box = () => get<HTMLInputElement>(".search input");
const back = async () => { history.back(); await settled(60); };
const layers = () => (history.state as { ckLayers?: string[] } | null)?.ckLayers ?? [];
/** What startPushClient does with the service worker's message when an alert is tapped (push.ts, onMessage). */
const tapAlert = async (hash: string) => {
  window.dispatchEvent(new Event(ALERT_OPENS));
  await new Promise<void>((done) => afterBackSteps(() => {
    const from = location.href;
    if (openFromNotification(history, hash, location.hash)) hashMoved(from);
    else location.hash = hash;
    done();
  }));
  await settled(60);
};
const original = globalThis.fetch;
let root: ReturnType<typeof createRoot>;
beforeEach(async () => {
  window.happyDOM.setInnerWidth(390);
  history.pushState(null, "", "#/east");
  const day = new Date().toISOString();
  const tickets = ["Opal", "Onyx"].map((title) => ({ id: `t_${title.toLowerCase()}`, title, status: "review", tags: [], createdAt: day, updatedAt: day, body: "" }));
  globalThis.fetch = (async (path: string) => {
    const url = new URL(path, location.href);
    if (url.pathname === "/api/profiles") return Response.json([{ slug: "east", name: "east", path: "/east" }]);
    if (url.pathname.endsWith("/tickets")) return Response.json({ tickets, doneTotal: 0 });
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

for (const [what, hash] of [["a ticket", "#/east/t_onyx"], ["a message", "#/~messages/m1"]]) {
  test(`an alert for ${what} tapped over the search: one Back returns to the board, and no dead one is left`, async () => {
    await tapAlert(hash);
    expect(location.hash).toBe(hash);
    await back();
    expect(location.hash).toBe("#/east");
    expect(!!box()).toBe(false);
    expect(layers()).toEqual([]);
    // The words stay behind the search button.
    expect(get(".board-search-btn .topbar-dot")).toBeTruthy();
    get(".board-search-btn")!.click();
    await wait(box);
    expect(box()!.value).toBe("Opal");
  });
}

test("an alert tapped in a ticket opened from the results: Back returns to that ticket, then the results, then the board", async () => {
  get(".card")!.click();
  await wait(() => location.hash.includes("t_opal"));
  await settled(60);
  await tapAlert("#/east/t_onyx");
  expect(location.hash).toBe("#/east/t_onyx");
  await back();
  expect(location.hash).toBe("#/east/t_opal");
  await back();
  expect(location.hash).toBe("#/east");
  expect(box()!.value).toBe("Opal");
  await back();
  expect(!!box()).toBe(false);
  expect(layers()).toEqual([]);
});
