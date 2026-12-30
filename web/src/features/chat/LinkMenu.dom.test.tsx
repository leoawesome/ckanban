// The menu of a link in a message: pointing, holding and the keyboard, what it offers on the Mac and on a phone, and that
// one click still does what it did.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { Markdown } = await import("./Transcript");
const { FileLinkContext } = await import("../../lib/fileLinkContext");
const { LookOnly } = await import("../../lib/lookOnly");
const { OPEN, placeForPages } = await import("../webview/openInApp");
const { HOLD_MS, LEAVE_MS, OPEN_MS } = await import("./LinkMenu");

const know = (path: string, kind = "file", runs = false) => ({ root: "mac" as const, rel: path, path: path.replace("~", "/Users/sam"), kind: kind as "file" | "folder", runs });
const KNOWN = new Map([["~/notes/list.md", know("~/notes/list.md")], ["~/notes", know("~/notes", "folder")], ["~/tidy.command", know("~/tidy.command", "file", true)]]);
const TEXT = "See `~/notes/list.md` in `~/notes`, run `~/tidy.command`, open [the shop](https://example.com/shop) or http://localhost:3000/menu";
let did: string[];
let root: ReturnType<typeof createRoot>;
const realOpen = window.open;
const onPage = (e: Event) => { did.push(`board browser ${(e as CustomEvent).detail.url}`); };
beforeEach(() => { did = []; window.open = ((u: string) => { did.push(`tab ${u}`); return null; }) as never; window.addEventListener(OPEN, onPage); });
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  window.open = realOpen;
  window.removeEventListener(OPEN, onPage);
  window.happyDOM.setInnerWidth(1280);
  window.happyDOM.setURL("http://localhost:4000/");
});
afterAll(() => GlobalRegistrator.unregister());

/** `narrow`: a computer's column no wider than a phone (a ticket beside the Chat page). */
async function show({ phone = false, narrow = false, look = false, menu = true } = {}) {
  window.happyDOM.setInnerWidth(phone || narrow ? 390 : 1280);
  Object.defineProperty(navigator, "maxTouchPoints", { configurable: true, value: phone ? 5 : 0 });
  window.happyDOM.setURL(phone ? "https://mac.example.ts.net/" : "http://localhost:4000/");
  const links = {
    find: async (ps: string[]) => new Set(ps.filter((p) => KNOWN.has(p))), open: (p: string) => void did.push(`file ${p}`),
    ...(menu ? { about: (p: string) => KNOWN.get(p), onMac: (p: string, a: string) => void did.push(`${a} ${p}`), downloadUrl: (p: string) => `/dl?${p}`, beside: () => true } : {}),
  };
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(createElement(LookOnly.Provider, { value: look ? "Rosa" : null } as never, createElement(FileLinkContext.Provider, { value: links }, createElement(Markdown, { text: TEXT })))));
  // happy-dom lays nothing out.
  document.querySelectorAll<HTMLElement>(".md a").forEach((a) => { a.getClientRects = () => [new DOMRect(100, 300, 80, 20)] as unknown as DOMRectList; });
}
const link = (words: string) => [...document.querySelectorAll<HTMLAnchorElement>(".md a")].find((a) => a.textContent!.includes(words))!;
const menu = () => document.querySelector(".link-menu");
const rows = () => [...document.querySelectorAll<HTMLButtonElement>(".link-menu [role=menuitem]")];
const labels = () => rows().map((r) => r.querySelector(".menu-label")!.textContent);
const pick = (label: string) => act(async () => { rows().find((r) => r.textContent!.includes(label))!.click(); await Bun.sleep(5); });
const wait = (ms: number) => act(async () => { await Bun.sleep(ms); });
const point = (el: Element, type: string, pointerType = "mouse", more: object = {}) => act(async () => { el.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerType, isPrimary: true, ...more })); });
const click = async (el: Element, more: object = {}) => {
  const e = new MouseEvent("click", { bubbles: true, cancelable: true, ...more });
  // Nothing may leave the page here.
  const stop = (x: Event) => { if (!x.defaultPrevented) { did.push("browser's own way"); x.preventDefault(); } };
  window.addEventListener("click", stop, { once: true });
  await act(async () => { el.dispatchEvent(e); await Bun.sleep(0); });
  window.removeEventListener("click", stop);
};
const key = (k: string, el: Element = document.activeElement!) => act(async () => { el.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true })); });

test("pointing at a path opens its menu after a short wait; it stays while the mouse is in it and goes after", async () => {
  await show();
  await point(link("list.md"), "pointerover");
  await wait(OPEN_MS / 2);
  expect(menu()).toBeNull();
  await wait(OPEN_MS);
  expect(document.querySelector(".link-menu-head span")!.textContent).toBe("/Users/sam/notes/list.md");
  expect(labels()).toEqual(["Open beside the chat", "Open with default app", "Reveal in Finder"]);
  // Out of the link and into the menu.
  await point(link("list.md"), "pointerout");
  await point(menu()!, "pointerover");
  await wait(LEAVE_MS * 1.5);
  expect(menu()).not.toBeNull();
  await point(menu()!, "pointerout");
  await wait(LEAVE_MS * 1.5);
  expect(menu()).toBeNull();
  // Passing over it shows nothing.
  await point(link("list.md"), "pointerover");
  await point(link("list.md"), "pointerout");
  await wait(OPEN_MS * 1.3);
  expect(menu()).toBeNull();
});

test("one click opens at once, ⇧⌘ click uses the Mac's app; a folder shows in Finder and a program never runs", async () => {
  await show();
  await click(link("list.md"));
  await click(link("list.md"), { metaKey: true, shiftKey: true });
  await click([...document.querySelectorAll(".md a")].find((a) => (a as HTMLElement).dataset.path === "~/notes")!);
  await click(link("tidy"), { metaKey: true, shiftKey: true });
  await click(link("the shop"), { metaKey: true, shiftKey: true });
  expect(did).toEqual(["file ~/notes/list.md", "open ~/notes/list.md", "reveal ~/notes", "reveal ~/tidy.command", "board browser https://example.com/shop"]);
  did = [];
  // As the browser does it: a click and ⌘ click on a web address.
  await click(link("the shop"));
  await click(link("the shop"), { metaKey: true });
  expect(did).toEqual(["browser's own way", "browser's own way"]);
});

test("the keyboard: down opens the menu on the link, arrows move, Enter's click picks, Escape gives the link back", async () => {
  await show();
  link("tidy").focus();
  await key("ArrowDown");
  expect(labels()).toEqual(["Open beside the chat", "Reveal in Finder"]);
  expect(document.activeElement).toBe(rows()[0]);
  await key("ArrowUp");
  expect(document.activeElement).toBe(rows()[1]);
  await key("Escape");
  expect(menu()).toBeNull();
  expect(document.activeElement).toBe(link("tidy"));
  await key("ArrowDown");
  await pick("Reveal");
  expect(did).toEqual(["reveal ~/tidy.command"]);
  expect(menu()).toBeNull();
});

test("a web address opens in a new tab or the board's browser, beside the chat where there is a place", async () => {
  await show();
  link("the shop").focus();
  await key("ArrowDown");
  expect(labels()).toEqual(["Open in a new tab", "Open in the board's browser"]);
  await pick("new tab");
  const leave = placeForPages((u) => did.push(`beside ${u}`));
  await key("ArrowDown", link("the shop"));
  expect(labels()).toEqual(["Open in a new tab", "Open beside the chat"]);
  await pick("beside");
  leave();
  expect(did).toEqual(["tab https://example.com/shop", "beside https://example.com/shop"]);
});

test("in a column as narrow as a phone a computer keeps its own menu: no sheet over the chat, no phone's words", async () => {
  await show({ narrow: true });
  await point(link("shop"), "pointerover");
  await wait(OPEN_MS * 1.3);
  expect(labels()[0]).toBe("Open in a new tab");
  expect(document.querySelector(".menu-sheet")).toBeNull();
  await point(link("shop"), "pointerout");
  await wait(LEAVE_MS * 1.5);
  expect(menu()).toBeNull();
});

test("on a phone a tap opens, a held finger shows the menu, and letting go is no tap", async () => {
  await show({ phone: true });
  await click(link("list.md"));
  expect(did).toEqual(["file ~/notes/list.md"]);
  did = [];
  // A finger that moves is a scroll.
  await point(link("list.md"), "pointerdown", "touch", { clientX: 10, clientY: 10 });
  await point(link("list.md"), "pointermove", "touch", { clientX: 10, clientY: 40 });
  await wait(HOLD_MS * 1.2);
  expect(menu()).toBeNull();
  await point(link("list.md"), "pointerdown", "touch", { clientX: 10, clientY: 10 });
  await wait(HOLD_MS * 1.2);
  expect(labels()).toEqual(["Open file", "Download"]);
  await point(link("list.md"), "pointerup", "touch");
  await click(link("list.md"));
  expect(did).toEqual([]);
  await pick("Open file");
  expect(did).toEqual(["file ~/notes/list.md"]);
});

test("on a phone a folder and an address of the Mac say what they are instead of failing", async () => {
  await show({ phone: true });
  await click([...document.querySelectorAll(".md a")].find((a) => (a as HTMLElement).dataset.path === "~/notes")!);
  expect(menu()!.textContent).toContain("This is a folder on your Mac.");
  expect(labels()).toEqual(["Copy path"]);
  await click(link("localhost"));
  expect(menu()!.textContent).toContain("only works on your Mac");
  expect(labels()).toEqual(["Open in the board's browser"]);
  await act(async () => { rows()[0].click(); await Bun.sleep(1100); });
  expect(did).toEqual(["board browser http://localhost:3000/menu"]);
});

test("no menu for someone a ticket was shared with, nor for a path while the board is older than the page", async () => {
  await show({ look: true, menu: false });
  for (const l of ["list.md", "the shop"]) await point(link(l), "pointerover");
  await wait(OPEN_MS * 1.3);
  link("the shop").focus();
  await key("ArrowDown");
  expect(menu()).toBeNull();
  await click(link("the shop"), { metaKey: true, shiftKey: true });
  await click(link("list.md"));
  expect(did).toEqual(["browser's own way", "file ~/notes/list.md"]);
  act(() => root.unmount());
  await show({ menu: false });
  await point(link("list.md"), "pointerover");
  await wait(OPEN_MS * 1.3);
  expect(menu()).toBeNull();
});
