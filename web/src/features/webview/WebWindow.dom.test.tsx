// The web pages in Outputs and the browser window, in a browser-like page (happy-dom) with a stand-in socket and board.
// Where things stand and how they look needs a real browser: test/contract/web-tab-window.test.ts.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import type { Ticket } from "../../lib/api";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());
let small = false;
window.matchMedia = ((q: string) => ({ get matches() { return small && q.includes("max-width"); }, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia;

// ---- what happy-dom lacks: drawing, and the browser's store for pictures
const drawnNumbers: string[] = [];
HTMLCanvasElement.prototype.getBoundingClientRect = () => ({ left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600, x: 0, y: 0, toJSON() {} });
HTMLCanvasElement.prototype.getContext = (() => new Proxy({}, { get: (_, k) => (k === "fillText" ? (t: string) => { drawnNumbers.push(t); } : () => {}), set: () => true })) as never;
HTMLCanvasElement.prototype.toBlob = function (yes: BlobCallback) { yes(new Blob(["jpg"], { type: "image/jpeg" })); };
(globalThis as any).createImageBitmap = async () => ({ width: 800, height: 600, close() {} });
const kept = new Map<string, unknown>();
let keeps = true;
const later = (r: any, fn: () => unknown) => { queueMicrotask(() => { r.result = fn(); r.onsuccess?.(); }); return r; };
const store = { put: (v: unknown, k: string) => ({ do: () => kept.set(k, v) }), get: (k: string) => ({ do: () => kept.get(k) }), getAllKeys: () => ({ do: () => [...kept.keys()] }), delete: (k: string) => ({ do: () => kept.delete(k) }) };
(globalThis as any).indexedDB = {
  open: () => later({}, () => ({ transaction: () => {
    const t: any = {};
    t.objectStore = () => new Proxy(store, { get: (s: any, name: string) => (...a: unknown[]) => {
      const r: any = {};
      queueMicrotask(() => { if (!keeps && name === "put") return t.onabort?.(); r.result = s[name](...a).do(); t.oncomplete?.(); });
      return r;
    } });
    return t;
  } })),
};

// ---- the board
class Sock {
  static all: Sock[] = [];
  static get last() { return Sock.all.at(-1)!; }
  readyState = 0;
  sent: any[] = [];
  onopen?: () => void; onmessage?: (e: { data: unknown }) => void; onclose?: () => void;
  constructor(readonly url: string) { Sock.all.push(this); }
  send(s: string) { this.sent.push(JSON.parse(s)); }
  close() { this.readyState = 3; }
  heard = (t: string) => this.sent.filter((m) => m.t === t);
}
(globalThis as any).WebSocket = Sock;
(globalThis as any).EventSource = class { addEventListener() {} close() {} };
const SECRET = "s3cret-in-the-address";
const CART = "http://localhost:5173/cart", OUT = "http://localhost:5173/checkout";
let pages: any;
let fail: "" | "chat" | "upload" = "";
const posts: { url: string; text: string; requestId: string }[] = [];
let uploads = 0;
globalThis.fetch = (async (url: string, init?: RequestInit) => {
  url = String(url);
  if (url.endsWith("/web-pages")) return Response.json(pages);
  if (init?.method === "POST" && url.endsWith("/chat")) {
    posts.push({ url, ...JSON.parse(String(init.body)) });
    return fail === "chat" ? Response.json({ error: "Busy" }, { status: 500 }) : Response.json({});
  }
  return Response.json({});
}) as unknown as typeof fetch;
// Uploads go through XMLHttpRequest for their progress.
(globalThis as any).XMLHttpRequest = class {
  upload = { addEventListener() {} }; status = 0; responseText = ""; response: unknown; onload?: () => void; onerror?: () => void; onloadend?: () => void;
  on: Record<string, () => void> = {};
  addEventListener(k: string, f: () => void) { this.on[k] = f; }
  open() {} setRequestHeader() {} abort() {} getResponseHeader() { return null; }
  send() {
    queueMicrotask(() => {
      this.status = fail === "upload" ? 400 : 200;
      this.responseText = JSON.stringify(fail === "upload" ? { error: "No" } : { url: `/api/attachments/${++uploads}.jpg`, name: "page.jpg" });
      this.response = this.responseText;
      this.onload?.(); this.on.load?.();
    });
  }
};

const { act, createElement, StrictMode } = await import("react");
const { createRoot } = await import("react-dom/client");
const { WebPages } = await import("./WebPages");
const { Toaster, undoLatest } = await import("../../components/toast");
const { webKey } = await import("./webMessage");
const { changeComments } = await import("../files/commentStore");

let root: ReturnType<typeof createRoot>;
let chats = 0;
const q = <T extends HTMLElement = HTMLElement>(s: string) => document.querySelector<T>(s);
const tick = (ms = 0) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
const click = async (el: HTMLElement | null) => { await act(async () => { el!.click(); }); await tick(); };
const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => (b.getAttribute("aria-label") ?? b.textContent) === label) ?? null;
const put = (el: HTMLInputElement | HTMLTextAreaElement, text: string) => act(async () => {
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!.call(el, text);
  el.dispatchEvent(new Event("input", { bubbles: true }));
});
const key = (k: string, el: Element = document.activeElement!) => act(async () => { el.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true })); });
const say = (m: object, s = Sock.last) => act(async () => { s.onmessage?.({ data: JSON.stringify(m) }); });
let n = 0;
const picture = async (sharp = false) => {
  await say({ t: "picture", n: ++n, w: 800, h: 600, sharp });
  await act(async () => { Sock.last.onmessage!({ data: new Uint8Array([n]).buffer }); });
  await tick();
};
const page = (url: string, more: object = {}) => say({ t: "page", url: `${url}?token=${SECRET}`, share: url, title: "A page", loading: false, back: false, local: true, signedIn: false, ...more });
const tap = (x: number, y: number) => act(async () => {
  const o = { bubbles: true, cancelable: true, clientX: x * 800, clientY: y * 600, pointerId: 1, pointerType: small ? "touch" : "mouse", button: 0 };
  for (const t of ["pointerdown", "pointerup"]) q(".wv-pane")!.dispatchEvent(new PointerEvent(t, o));
});
const start = async () => {
  await act(async () => { Sock.last.readyState = 1; Sock.last.onopen!(); });
  await say({ t: "started", session: "s1", browser: { id: "main", name: "Kanban" } });
};
const show = async () => {
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(createElement(WebPages, { slug: "red", ticket: { id: "t_1" } as Ticket, onChat: () => { chats++; } })));
  await tick();
};
const open = async (url = CART) => {
  await show();
  await click(button("Open localhost:5173/cart"));
  await start();
  await page(url);
  await picture();
};
const rect = { x: 0.1, y: 0.1, w: 0.2, h: 0.1 };
const part = (words: string) => say({ t: "part", rect, part: { kind: "button", words, near: "", selector: `#${words}`, key: `button|${words}|` } });
/** Comments on, with the page held. */
const hold = async () => { await click(button("Comment")); await picture(true); };
const add = async (words: string, note: string) => {
  await tap(0.2, 0.15);
  await part(words);
  await put(q<HTMLTextAreaElement>(".mc-note")!, note);
  await click(button("Add comment"));
};
const comments = () => [...document.querySelectorAll(".mc-open b")].map((e) => e.textContent);
const close = () => { act(() => root.unmount()); document.body.replaceChildren(); };

beforeEach(() => {
  small = false; keeps = true; fail = ""; chats = 0; n = 0; uploads = 0;
  posts.length = drawnNumbers.length = 0;
  Sock.all = [];
  changeComments(webKey("red", "t_1"), () => []);
  localStorage.clear(); kept.clear();
  pages = { state: "ready", browser: { id: "main", name: "Kanban" }, pages: [{ url: CART, name: "localhost:5173/cart", browser: "shop", live: false }] };
});
afterEach(close);

test("Outputs: the agent's pages and any other; nothing opens by itself", async () => {
  await show();
  expect([...document.querySelectorAll(".link-label")].map((e) => e.textContent)).toEqual(["localhost:5173/cart"]);
  expect(button("Open another web page")).not.toBeNull();
  expect(Sock.all).toHaveLength(0);
  await click(button("Open localhost:5173/cart"));
  await start();
  expect(Sock.last.sent[0]).toMatchObject({ t: "start", url: CART, browser: "shop" });
  // Before a page is there it has no name yet.
  const label = () => q(".wv-keys")!.getAttribute("aria-label");
  expect(label()).toBe("The web page. What you type goes to it");
  await page(CART);
  expect(label()).toBe("The web page A page. What you type goes to it");
  await click(button("Close the browser"));
  expect(Sock.last.sent.at(-1)).toEqual({ t: "end" });
  expect(q(".wv")).toBeNull();
});

test("Outputs: only the last row without pages, setting up a browser, or nothing at all", async () => {
  pages.pages = [];
  await show();
  expect(q(".link-row")).toBeNull();
  await click(button("Open another web page"));
  expect(Sock.all).toHaveLength(0);
  expect(document.activeElement).toBe(q(".wv-address input"));
  await put(q<HTMLInputElement>(".wv-address input")!, "localhost:3000");
  await act(async () => q<HTMLFormElement>(".wv-address")!.requestSubmit());
  await start();
  expect(Sock.last.sent[0]).toMatchObject({ url: "localhost:3000", browser: "main" });
  close();
  pages = { state: "setup", browser: null, pages: [] };
  await show();
  expect(button("Set up")).not.toBeNull();
  close();
  pages = { state: "none", browser: null, pages: [] };
  await show();
  expect(document.body.textContent).toBe("");
});

test("React's development mode runs effects twice: the window still opens its page, once, and closing ends it", async () => {
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(createElement(StrictMode, null, createElement(WebPages, { slug: "red", ticket: { id: "t_1" } as Ticket, onChat() {} }))));
  await tick();
  await click(button("Open localhost:5173/cart"));
  await tick(5);
  expect(Sock.all).toHaveLength(1);
  await start();
  await page(CART);
  await picture();
  expect(Sock.last.heard("start")).toHaveLength(1);
  expect(Sock.last.heard("end")).toEqual([]);
  await click(button("Close the browser"));
  await tick(5);
  expect(Sock.last.heard("end")).toHaveLength(1);
});

test("a page link of the agent that isn't a web page is left out", async () => {
  pages.pages.push({ url: "javascript:alert(1)", name: "Free cakes", browser: "main", live: false });
  await show();
  expect(document.body.textContent).not.toContain("Free cakes");
});

const logins = (n: number, list = [["ann@example.com", ""], ["bo@example.com", "my.example.com"]]) => say({ t: "logins", n, rect, site: "shop.example.com", account: true, list: list.map(([name, site], i) => ({ id: `${n}.${i}`, name, site })) });
const rows = () => [...document.querySelectorAll(".wv-login")].map((e) => e.textContent);

test("saved logins at the field: arrows and Return pick one, Escape closes only the list, other keys go on", async () => {
  await open();
  await tap(0.2, 0.15);
  q(".wv-keys")!.focus();
  await logins(1);
  expect(rows()).toEqual(["ann@example.com••••••••", "bo@example.commy.example.com"]);
  expect(q(".wv-logins")!.textContent).toContain("Saved passwords for shop.example.com, from Google");
  // Return is the page's as long as no login is chosen.
  await key("Enter");
  expect(Sock.last.heard("key")).toEqual([{ t: "key", key: "Enter" }]);
  await key("Escape");
  expect(rows()).toEqual([]);
  expect(Sock.last.heard("key")).toHaveLength(1);
  // The same list, said again as the page scrolls, stays closed; the next one opens.
  await logins(1);
  expect(rows()).toEqual([]);
  await logins(2);
  await key("ArrowDown");
  await key("ArrowDown");
  await key("Enter");
  expect(Sock.last.heard("login")).toEqual([{ t: "login", id: "2.1" }]);
  expect(Sock.last.heard("key")).toHaveLength(1);
  expect(rows()).toEqual([]);
  // The board takes a list back.
  await logins(3);
  await logins(3, []);
  expect(q(".wv-logins")).toBeNull();
});

test("saved logins on a phone stand above the typing box, and a picked one closes it", async () => {
  small = true;
  await open();
  await tap(0.2, 0.15);
  await say({ t: "field", field: { kind: "email", label: "Email", value: "", password: false, multiline: false } });
  await logins(1);
  expect(q(".wv-logins")!.nextElementSibling).toBe(q(".wv-type"));
  await key("Escape", q("#wv-type")!);
  expect(q(".wv-logins")).toBeNull();
  expect(q(".wv-type")).not.toBeNull();
  await logins(2);
  await click(document.querySelectorAll<HTMLElement>(".wv-login")[0]);
  expect(Sock.last.heard("login")).toEqual([{ t: "login", id: "2.0" }]);
  expect(q(".wv-type")).toBeNull();
});

test("the question after a sign-in says where a password goes, and each answer goes out once", async () => {
  await open();
  const ask = (id: string, more: object = {}) => say({ t: "save", id, site: "shop.example.com", name: "ann@example.com", update: false, account: true, ...more });
  await ask("s1");
  expect(q(".wv-save")!.textContent).toContain("Save password for shop.example.com?");
  expect(q(".wv-save")!.textContent).toContain("Goes to your Google account");
  await click(button("Save"));
  await ask("s2", { update: true, account: false });
  expect(q(".wv-save")!.textContent).toContain("Saved in the browser “Kanban” only");
  await click(button("Update"));
  await ask("s3");
  await click(button("Never for this site"));
  await ask("s4");
  await key("Escape");
  expect(Sock.last.heard("save")).toEqual([{ t: "save", id: "s1", do: "save" }, { t: "save", id: "s2", do: "save" }, { t: "save", id: "s3", do: "never" }, { t: "save", id: "s4", do: "no" }]);
  await ask("s5");
  await say({ t: "save", id: null });
  expect(q(".wv-save")).toBeNull();
});

test("clicks and keys go to the page; nothing typed is kept in this browser", async () => {
  await open();
  await tap(0.5, 0.25);
  expect(Sock.last.heard("tap")).toEqual([{ t: "tap", x: 0.5, y: 0.25 }]);
  const keys = q<HTMLTextAreaElement>(".wv-keys")!;
  await act(async () => { keys.value = "hunter2"; keys.dispatchEvent(new InputEvent("input", { bubbles: true })); });
  await key("Enter", keys);
  expect(Sock.last.heard("text")).toEqual([{ t: "text", text: "hunter2" }]);
  expect(Sock.last.heard("key")).toEqual([{ t: "key", key: "Enter" }]);
  expect(keys.value).toBe("");
  expect(JSON.stringify({ ...localStorage, ...sessionStorage })).not.toContain("hunter2");
});

test("on a phone a tapped field opens a box; a password is masked and never shown again", async () => {
  small = true;
  await open();
  await say({ t: "field", field: { kind: "text", label: "Search", value: "" } });
  expect(q(".wv-type")).toBeNull(); // the page took the cursor by itself
  await tap(0.5, 0.5);
  await say({ t: "field", field: { kind: "password", label: "Password", value: "old-secret", password: true } });
  const box = q<HTMLInputElement>(".wv-type input")!;
  expect([box.type, box.value]).toEqual(["password", ""]);
  await put(box, "new-secret");
  await click(button("Done"));
  expect(Sock.last.heard("fill")).toEqual([{ t: "fill", text: "new-secret" }]);
  expect(q(".wv-type")).toBeNull();
  expect(document.activeElement).toBe(q(".wv-keys"));
  expect(JSON.stringify({ ...localStorage, ...sessionStorage })).not.toContain("secret");
});

test("the page moving the cursor to another field closes the box, so words can't land there", async () => {
  small = true;
  await open();
  await tap(0.5, 0.5);
  await say({ t: "field", field: { kind: "text", label: "Code", value: "" } });
  expect(q(".wv-type")).not.toBeNull();
  const now = Date.now;
  Date.now = () => now() + 60_000;
  try {
    await say({ t: "field", field: { kind: "text", label: "Code", value: "12" } });
    expect(q(".wv-type")).not.toBeNull();
    await say({ t: "field", field: { kind: "text", label: "Amount", value: "" } });
    expect(q(".wv-type")).toBeNull();
  } finally { Date.now = now; }
});

test("a list gets the board's own; choosing closes it for good", async () => {
  await open();
  const field = { kind: "select", label: "Cake", value: "Plum", options: ["Plum", "Lemon"] };
  await tap(0.5, 0.5);
  await say({ t: "field", field });
  await click(document.querySelectorAll<HTMLElement>("[role=option]")[1]);
  expect(Sock.last.heard("choose")).toEqual([{ t: "choose", index: 1 }]);
  // The page tells its new value: that must not open the list again.
  await say({ t: "field", field: { ...field, value: "Lemon" } });
  await tick(450);
  expect(q("[role=option]")).toBeNull();
});

test("a page's question is only answered by its own buttons", async () => {
  await open();
  await say({ t: "question", id: "q1", kind: "confirm", text: "Place the order?" });
  const box = q('[role="alertdialog"]')!;
  expect(document.activeElement).toBe(box);
  for (const k of ["Enter", " ", "Escape"]) await key(k);
  await click(q(".wv-ask"));
  expect(q(".wv")).not.toBeNull();
  expect(Sock.last.heard("answer")).toEqual([]);
  await click(button("Cancel"));
  expect(Sock.last.heard("answer")).toEqual([{ t: "answer", id: "q1", ok: false }]);
  await say({ t: "question", id: "q0", kind: "confirm", text: "Never mind" });
  await say({ t: "gone", id: "q0" });
  expect(q('[role="alertdialog"]')).toBeNull();
  await say({ t: "question", id: "q2", kind: "confirm", text: "Sure?" });
  await click(button("Close the browser"));
  expect(Sock.last.heard("answer")).toHaveLength(1);
});

test("signed in, waiting, a page that doesn't answer, and a lost connection each say so", async () => {
  await open();
  await page("https://bank.example/", { local: false, signedIn: true });
  expect(q("#wv-line")!.textContent).toBe("You are signed in here. What you click or type really happens.");
  await page(CART, { signedIn: true });
  expect(q("#wv-line")!.hidden).toBe(true);
  await act(async () => { Sock.last.readyState = 3; Sock.last.onclose!(); });
  expect(q("#wv-line")!.textContent).toBe("The connection is gone. Connecting again…");
  await tick(550);
  await act(async () => { Sock.last.readyState = 1; Sock.last.onopen!(); });
  expect(Sock.last.sent[0]).toMatchObject({ t: "start", resume: "s1" });
  await say({ t: "wait", by: { title: "New logo", board: "Bakery" }, place: 1 });
  expect(q(".wv-cover")!.textContent).toContain('Used now by "New logo" (Bakery)');
  await say({ t: "started", session: "s1", browser: { id: "main", name: "Kanban" } });
  await say({ t: "error", code: "silent", text: "", url: `${CART}?token=${SECRET}`, share: CART });
  expect(q(".wv-cover")!.textContent).toContain("This page doesn't answer");
  await click([...document.querySelectorAll<HTMLButtonElement>(".wv-cover button")][0]);
  expect(posts).toHaveLength(1);
  expect(posts[0].text).toContain(`\`${CART}\``);
  expect(posts[0].text).not.toContain(SECRET);
  expect([chats, q(".wv")]).toEqual([1, null]);
});

test("comments on two pages survive closing, and go as one message with a numbered picture each", async () => {
  await open();
  await hold();
  await add("Pay", "Say Pay now");
  await add("Title", "Larger");
  await page(OUT);
  await picture(true);
  await add("Name", "Ask for the full name");
  expect(comments()).toEqual(["Say Pay now", "Larger", "Ask for the full name"]);
  expect(kept.size).toBe(2);
  expect(JSON.stringify({ ...localStorage, ...sessionStorage }) + [...kept.keys()]).not.toContain(SECRET);
  await click(button("Close the browser"));
  close();
  await show();
  expect(document.body.textContent).toContain("localhost:5173/checkout1 comment not sent");
  await click(button("Open localhost:5173/cart"));
  expect(comments()).toHaveLength(3);
  await click(button("Send 3 comments"));
  await tick(20);
  expect(posts).toHaveLength(1);
  expect(posts[0].text).toStartWith("My comments on 2 web pages (3 comments).");
  expect(posts[0].text).not.toContain(SECRET);
  expect(posts[0].text.match(/!\[image\]\(\/api\/attachments\/\d\.jpg\)/g)).toHaveLength(2);
  expect(drawnNumbers).toEqual(["1", "2", "3"]);
  expect([chats, q(".wv"), kept.size]).toEqual([1, null, 0]);
  expect(Object.keys(localStorage).filter((k) => k.includes("web pages"))).toEqual([]);
});

test("a picture that comes right after picking is the one with the part in it: the comment goes with that one", async () => {
  await open();
  await hold();
  await tap(0.2, 0.15);
  await part("Pay");
  // The page had just moved under the held picture.
  await picture(true);
  expect(q(".wv-sel")).toBeTruthy();
  await put(q<HTMLTextAreaElement>(".mc-note")!, "Bigger");
  await click(button("Add comment"));
  const views = [...kept].filter(([k]) => k.includes("v_")).map(([, v]) => [...new Uint8Array((v as { bytes: ArrayBuffer }).bytes)]);
  expect(views).toEqual([[n]]);
});

test("a failed send keeps every comment, and trying again is the same message to the board", async () => {
  await open();
  await hold();
  await add("Pay", "Say Pay now");
  fail = "chat";
  await click(button("Send 1 comment"));
  await tick(20);
  expect([comments(), kept.size, chats]).toEqual([["Say Pay now"], 1, 0]);
  fail = "";
  await click(button("Send 1 comment"));
  await tick(20);
  expect(posts).toHaveLength(2);
  expect(posts[1]).toEqual(posts[0]);
  expect([uploads, chats, kept.size]).toEqual([1, 1, 0]);
});

test("comments that did go take their old \"not sent\" away", async () => {
  await open();
  const toasts = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => toasts.render(createElement(Toaster)));
  const lines = () => [...document.querySelectorAll(".toast:not(.leaving) .toast-text")].map((t) => t.textContent!);
  try {
    await hold();
    await add("Pay", "Say Pay now");
    fail = "chat";
    await click(button("Send 1 comment"));
    await tick(20);
    expect(lines().filter((l) => l.startsWith("Comments not sent"))).toHaveLength(1);
    fail = "";
    await click(button("Send 1 comment"));
    await tick(20);
    expect(lines().filter((l) => l.startsWith("Comments not sent"))).toEqual([]);
    expect(lines().some((l) => /sent/i.test(l))).toBe(true);
  } finally {
    act(() => toasts.unmount());
  }
});

test("pictures that can't be kept or uploaded don't stop the comments", async () => {
  keeps = false;
  await open();
  await hold();
  await add("Pay", "Say Pay now");
  expect(kept.size).toBe(0);
  fail = "upload";
  await click(button("Send 1 comment"));
  for (let i = 0; i < 40 && !chats; i++) await tick(100);
  expect(posts).toHaveLength(1);
  expect(posts[0].text).toContain("Say Pay now");
  expect(posts[0].text).toContain("(There is no picture of this page.)");
}, 10_000);

test("the last comment gone takes the picture with it; a half-written one isn't lost by a click beside it", async () => {
  await open();
  await hold();
  await add("Pay", "Say Pay now");
  await tap(0.2, 0.15);
  await part("Title");
  await put(q<HTMLTextAreaElement>(".mc-note")!, "Half a tho");
  await click(button("Close the browser"));
  expect(q<HTMLTextAreaElement>(".mc-note")!.value).toBe("Half a tho");
  await click(button("Cancel"));
  expect(q("[role=alertdialog] h3")!.textContent).toBe("Discard draft?");
  await click(button("Discard"));
  await click(button("Delete comment 1"));
  await tick(10);
  expect([comments(), kept.size]).toEqual([[], 0]);
});

for (const how of ["kept", "that the browser won't keep"]) {
  test(`Undo brings a deleted comment back with its picture, one ${how}`, async () => {
    keeps = how === "kept";
    await open();
    await hold();
    await add("Pay", "Say Pay now");
    await add("Title", "Larger");
    const before = [...kept.keys()];
    await click(button("Delete comment 1"));
    await click(button("Delete comment 1"));
    await tick(10);
    expect([comments(), kept.size]).toEqual([[], 0]);
    await act(async () => { undoLatest(); });
    await act(async () => { undoLatest(); });
    await tick(10);
    expect(comments()).toEqual(["Say Pay now", "Larger"]);
    expect([...kept.keys()]).toEqual(before);
    await click(button("Send 2 comments"));
    await tick(20);
    expect(posts[0].text).toContain("![image](/api/attachments/1.jpg)");
  });
}

test("without a mouse: arrows move a cross, Enter comments on the part under it, Escape stops", async () => {
  await open();
  await hold();
  const keys = q(".wv-keys")!;
  expect(document.activeElement).toBe(keys);
  await key("ArrowRight");
  const [look] = Sock.last.heard("pick");
  expect(look.x).toBeCloseTo(0.52);
  await part("Pay");
  await key("Enter");
  expect(Sock.last.heard("pick")).toHaveLength(2);
  await part("Pay");
  expect(document.activeElement).toBe(q(".mc-note"));
  await click(button("Cancel"));
  await key("Escape", document.body);
  expect(button("Comment")!.getAttribute("aria-pressed")).toBe("false");
  expect(Sock.last.sent.at(-1)).toEqual({ t: "hold", on: false });
  expect(q(".wv")).not.toBeNull();
});
