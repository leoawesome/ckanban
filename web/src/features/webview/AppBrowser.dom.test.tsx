// "Open in" on the start page of the browser on no ticket: which board browser a new address opens in. In a
// browser-like page (happy-dom) with a stand-in socket and board; a real Chrome goes through it in
// test/contract/web-app-window.test.ts.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());

class Sock {
  static all: Sock[] = [];
  readyState = 0;
  sent: any[] = [];
  onopen?: () => void; onmessage?: (e: { data: unknown }) => void; onclose?: () => void;
  constructor(readonly url: string) { Sock.all.push(this); }
  send(s: string) { this.sent.push(JSON.parse(s)); }
  close() { this.readyState = 3; }
}
(globalThis as any).WebSocket = Sock;
(globalThis as any).EventSource = class { addEventListener() {} close() {} };

const browser = (id: string, name: string) => ({ id, name, default: id === "everyday", signedInByHand: [], lastSite: null });
const visited = (id: string, name: string, site: string, more = {}) => ({ browser: id, browserName: name, url: `https://${site}/`, title: `${site} home`, at: 1, own: true, site: false, ...more });
let browsers: object[], found: object[];
/** While set, the pages for typed words wait for it. */
let slow: Promise<void> | null = null;
globalThis.fetch = (async (url: string, init?: RequestInit) => {
  url = String(url);
  if (!url.includes("/board-browsers/history")) return Response.json(url.includes("rowsers") ? { boardBrowsers: browsers, browsers: [] } : {});
  const typed = !!JSON.parse(String(init!.body)).q;
  if (typed) await slow;
  return Response.json({ pages: typed ? found : [visited("studio", "Studio", "design.example")] });
}) as unknown as typeof fetch;

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { ChatBrowser } = await import("./AppBrowser");

let root: ReturnType<typeof createRoot>;
const q = <T extends HTMLElement = HTMLElement>(s: string) => document.querySelector<T>(s);
const tick = (ms = 0) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
const input = () => q<HTMLInputElement>(".wv-address input")!;
const button = (words: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent!.includes(words))!;
const chips = () => [...document.querySelectorAll<HTMLButtonElement>(".wv-chips button")];
const picked = () => chips().filter((b) => b.getAttribute("aria-pressed") === "true").map((b) => b.textContent);
const click = async (el: HTMLElement) => { await act(async () => { el.click(); }); await tick(); };
/** As a finger or mouse does: the press takes the cursor out of the address, unless the page says no. */
const press = async (el: HTMLElement) => {
  await act(async () => { if (el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }))) el.focus(); });
  await click(el);
};
const type = async (text: string) => {
  await act(async () => {
    input().focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input(), text);
    input().dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const enter = async () => { await act(async () => { q<HTMLFormElement>(".wv-address")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); }); await tick(); };
/** Which browser was really asked, for what. */
const opened = async () => {
  await act(async () => { for (const s of Sock.all) if (!s.readyState) { s.readyState = 1; s.onopen!(); } });
  return Sock.all.flatMap((s) => s.sent.filter((m) => m.t === "start").map((m) => [s.url.match(/board-browsers\/([^/]+)/)![1], m.browser, m.url]));
};
const show = async () => {
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(createElement(ChatBrowser, { pane: { full: false, onFull() {} }, onClose() {} })));
  await tick(10);
};
const close = () => { act(() => root.unmount()); document.body.replaceChildren(); };

beforeEach(() => {
  Sock.all = [];
  slow = null;
  browsers = [browser("everyday", "Everyday"), browser("personal", "Personal"), browser("studio", "Studio")];
  found = [visited("studio", "Studio", "bank.example", { site: true }), visited("personal", "Personal", "bank.example", { site: true, url: "https://bank.example/mine" })];
});
afterEach(close);

test("starts on the default browser each time; the old sentence is gone, and one browser has no row", async () => {
  await show();
  expect([chips().map((b) => b.textContent), picked()]).toEqual([["Everyday", "Personal", "Studio"], ["Everyday"]]);
  expect(document.body.textContent).not.toContain("Look around");
  await press(chips()[1]);
  expect(picked()).toEqual(["Personal"]);
  close();
  await show();
  expect(picked()).toEqual(["Everyday"]);
  close();
  browsers = browsers.slice(0, 1);
  await show();
  expect([!!input(), chips().length]).toEqual([true, 0]);
});

test("a typed address opens in the picked browser, and the row goes", async () => {
  await show();
  await type("bank.example/login");
  await press(chips()[1]);
  expect([input().value, document.activeElement === input()]).toEqual(["bank.example/login", true]);
  await enter();
  expect(await opened()).toEqual([["personal", "personal", "bank.example/login"]]);
  expect([chips().length, q(".wv-named")?.textContent]).toEqual([0, "Personal"]);
});

test("by keyboard: the text stays while the cursor is on the row, and comes back to the address", async () => {
  await show();
  await type("bank.exam");
  await act(async () => { chips()[2].focus(); });
  expect(input().value).toBe("bank.exam");
  await click(chips()[2]);
  expect([input().value, document.activeElement === input(), picked()]).toEqual(["bank.exam", true, ["Studio"]]);
  // Leaving both puts the address back, as before.
  await act(async () => { chips()[2].focus(); });
  await act(async () => { button("design.example").focus(); });
  expect(input().value).toBe("");
});

test("Enter stays in the picked browser; before a pick it opens the page found, as ever", async () => {
  await show();
  await type("bank");
  await tick(150);
  await press(chips()[1]);
  await enter();
  expect(await opened()).toEqual([["personal", "personal", "https://bank.example/mine"]]);
  close(); Sock.all = [];

  found = found.slice(0, 1);
  await show();
  await type("bank");
  await tick(150);
  await press(chips()[1]);
  await enter();
  expect(await opened()).toEqual([["personal", "personal", "https://www.google.com/search?q=bank"]]);
  close(); Sock.all = [];

  // The default pressed by hand is a pick too.
  await show();
  await press(chips()[0]);
  await type("bank");
  await tick(150);
  await enter();
  expect(await opened()).toEqual([["everyday", "everyday", "https://www.google.com/search?q=bank"]]);
  close(); Sock.all = [];

  await show();
  await type("bank");
  await tick(150);
  await enter();
  expect(await opened()).toEqual([["studio", "studio", "https://bank.example/"]]);
});

test("an Enter still waiting for the pages is off when a browser is picked", async () => {
  await show();
  let go!: () => void;
  slow = new Promise((r) => { go = r; });
  await type("bank");
  await enter();
  await press(chips()[1]);
  go();
  await tick(20);
  expect([await opened(), input().value]).toEqual([[], "bank"]);
});

test("a page found or visited opens in its own browser, whatever is picked", async () => {
  await show();
  await press(chips()[1]);
  await click(button("design.example"));
  expect(await opened()).toEqual([["studio", "studio", "https://design.example/"]]);
  close(); Sock.all = [];

  found = [visited("everyday", "Everyday", "bank.example", { site: true })];
  await show();
  await type("bank");
  await press(chips()[1]);
  await tick(150);
  expect(button("bank.example").textContent).toContain("in Everyday");
  await press(button("bank.example"));
  expect(await opened()).toEqual([["everyday", "everyday", "https://bank.example/"]]);
});

test("without a browser there is no row, and Add a browser opens the Browsers window in this one's place", async () => {
  browsers = [];
  const said: string[] = [];
  const heard = () => { said.push("browsers"); };
  window.addEventListener("ckanban:open-browsers", heard);
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(createElement(ChatBrowser, { pane: { full: false, onFull() {} }, onClose() { said.push("closed"); } })));
  await tick(10);
  expect(chips()).toEqual([]);
  await click(button("Add a browser"));
  window.removeEventListener("ckanban:open-browsers", heard);
  expect(said).toEqual(["closed", "browsers"]);
});
