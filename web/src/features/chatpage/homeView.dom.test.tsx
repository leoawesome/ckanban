// The ticket list of a teammate with a home board: its own list, the line for the other boards, and the way back.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { settled, until } from "../../lib/pageWait";

GlobalRegistrator.register({ url: "http://localhost:4000/#/~chat" });
afterAll(() => GlobalRegistrator.unregister());
Object.assign(globalThis, { EventSource: class { addEventListener() {} close() {} } });
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
const { createElement, useState } = await import("react");
const { createRoot } = await import("react-dom/client");
const { ChatPage } = await import("./ChatPage");
const { useChatPage } = await import("./useChatPage");
const { NO_PLACE } = await import("./place");
const { listedNow, setListed } = await import("./answers");

const PIP = "a".repeat(32), MOSS = "b".repeat(32), OLIVE = "c".repeat(32);
const at = new Date().toISOString();
const BAKERY = { slug: "bakery", name: "Corner bakery" }, SHOP = { slug: "shop", name: "Flower shop" };
const mate = (bot: string, label: string, homeBoard: object | null, main = false) => ({ bot, handle: label.toLowerCase(), label, does: "", main, running: false, last: null, fresh: 0, runsOn: null, homeBoard });
const ticket = (board: typeof BAKERY, id: string, state: string, by: string | null = null, more: object = {}) =>
  ({ board: board.slug, boardName: board.name, id, title: id, state, status: "review", label: null, ask: null, who: PIP, at, by, ...more });

let chats: any[], all: any[], reads: number, place: any, putPlace: (p: any) => void;
const original = globalThis.fetch;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  localStorage.clear();
  window.happyDOM.setInnerWidth(1440);
  reads = 0;
  chats = [mate(PIP, "Pip", BAKERY, true), mate(MOSS, "Moss", SHOP), mate(OLIVE, "Olive", null)];
  all = [ticket(BAKERY, "Hours", "asks"), ticket(BAKERY, "Tags", "check", MOSS), ticket(SHOP, "Roses", "asks", PIP), ticket(SHOP, "Vases", "asks", MOSS), ticket(SHOP, "Ribbon", "stuck", OLIVE),
    // Pip works on it, for somebody else.
    ticket(SHOP, "Wrap", "working", MOSS)];
  globalThis.fetch = (async (path: string) => {
    const { pathname } = new URL(path, location.href);
    if (pathname === "/api/chat-page/tickets") { reads++; return Response.json({ tickets: all }); }
    if (pathname === "/api/chat-page") return Response.json({ on: true, home: "shop", homeName: "Flower shop", chats, fresh: 0 });
    if (/\/seen$/.test(pathname)) return Response.json({ ok: true });
    const bot = /^\/api\/chat-page\/chats\/(\w+)$/.exec(pathname)?.[1];
    if (bot) return Response.json({ bot, home: "shop", chat: { id: `home${bot}`, title: "", face: `teammate:${bot}`, updatedAt: at, createdAt: at, started: true, running: false }, entries: [], older: null, tickets: {} });
    return new Promise(() => {});
  }) as unknown as typeof fetch;
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => { root.unmount(); document.body.innerHTML = ""; globalThis.fetch = original; });

async function open(phone = false) {
  window.happyDOM.setInnerWidth(phone ? 390 : 1440);
  function Host() {
    const page = useChatPage();
    const [p, setPlace] = useState(phone ? { ...NO_PLACE, bot: PIP } : NO_PLACE);
    const [covered, setCovered] = useState(false);
    place = p; putPlace = setPlace; cover = setCovered;
    return createElement(ChatPage, { page, phone, web: false, onWeb: () => {}, covered, place: p, onPlace: setPlace, onOpenTicket: () => setCovered(true), onOpenTeammate: () => {} });
  }
  root.render(createElement(Host));
  await until(() => get(phone ? ".chat-jump .waiting-btn" : ".chatp-list"), 5000);
  await settled();
}
let cover: (on: boolean) => void;
const get = (s: string) => document.querySelector<HTMLElement>(s);
const titles = () => [...document.querySelectorAll(".chatp-title")].map((e) => e.textContent);
const line = () => get(".chatp-other-boards");
const heading = () => get(".chatp-side h2")!.innerHTML;
const click = async (el: HTMLElement | null) => { el!.click(); await settled(); };
const pick = async (bot: string) => { putPlace({ ...place, bot }); await settled(); };
const needs = () => Number(get(".chatp-group.is-needs b")?.textContent ?? 0);
const UNDER = "<small>and what Pip started on other boards</small>";

test("the first list has the home board and what the teammate started elsewhere; the line counts the rest, and goes to every board's and back", async () => {
  await open();
  expect(heading()).toBe(`Corner bakery${UNDER}`);
  // Not Wrap: Pip only works on it.
  expect(titles()).toEqual(["Hours", "Roses", "Tags"]);
  expect([...document.querySelectorAll(".chatp-away")].map((e) => e.closest(".chatp-go")!.textContent)).toEqual(["RosesFlower shop"]);
  expect(line()!.textContent).toBe("2 more on other boards need you");
  const first = needs();
  const button = line()!;
  button.focus();
  const before = reads;
  await click(button);
  expect([heading(), line()!.textContent, needs()]).toEqual(["All tickets", "Back to Corner bakery", first + 2]);
  expect(titles()).toEqual(["Hours", "Roses", "Vases", "Ribbon", "Tags", "Wrap"]);
  expect(get(".chatp-away")).toBeNull();
  expect(document.activeElement === line()).toBe(true);
  await click(line());
  expect([heading(), titles().length, document.activeElement === button, reads]).toEqual([`Corner bakery${UNDER}`, 3, true, before]);
});

test("the line's words: one, one alone, and none", async () => {
  const words = async (tickets: any[]) => {
    all = tickets;
    await open();
    const said = [line()!.textContent, line()!.className.includes("is-needs"), heading()];
    root.unmount(); document.body.innerHTML = "";
    root = createRoot(document.body.appendChild(document.createElement("div")));
    return said;
  };
  const hours = ticket(BAKERY, "Hours", "asks"), vases = ticket(SHOP, "Vases", "asks", MOSS);
  expect(await words([hours, vases])).toEqual(["1 more on other boards needs you", true, "Corner bakery"]);
  expect(await words([vases])).toEqual(["1 on other boards needs you", true, "Corner bakery"]);
  expect(await words([hours, ticket(SHOP, "Wrap", "working", MOSS)])).toEqual(["Show all boards", false, "Corner bakery"]);
});

test("what the main teammate's own number counts is in its list, also when nobody handed it out; then the heading doesn't say it started it", async () => {
  all = [ticket(SHOP, "Orphan", "asks"), ticket(SHOP, "Vases", "asks", MOSS)];
  await open();
  expect(get(".chatp-lead")!.textContent).toContain("Needs you");
  expect([titles(), heading(), line()!.textContent]).toEqual([["Orphan"], "Corner bakery", "1 more on other boards needs you"]);
  // It is nobody's for Moss, who isn't the main one, but it stands on its home board.
  await pick(MOSS);
  expect([titles(), line()!.textContent]).toEqual([["Orphan", "Vases"], "Show all boards"]);
});

test("another teammate starts on its own list with the ticket beside the chat still open, and the back button names the list", async () => {
  await open();
  await click(line());
  await click(get('[data-ticket="shop/Vases"]'));
  expect(get(".chatp-bar .btn")!.textContent!.trim()).toBe("All tickets");
  await click(get(".chatp-bar .btn"));
  // The choice stays.
  expect([place.ticket, heading()]).toEqual([null, "All tickets"]);
  await click(get('[data-ticket="shop/Vases"]'));
  await pick(MOSS);
  expect([place.ticket, get(".chatp-bar .btn")!.textContent!.trim(), heading()]).toEqual([{ board: "shop", id: "Vases" }, "Flower shop", "Flower shop<small>and what Moss started on other boards</small>"]);
  await pick(PIP);
  expect(get(".chatp-bar .btn")!.textContent!.trim()).toBe("Corner bakery");
});

test("a teammate without a home board has every board's tickets, without a line", async () => {
  await open();
  await pick(OLIVE);
  expect([heading(), titles().length, line(), get(".chatp-away")]).toEqual(["All tickets", 6, null, null]);
});

test("nothing on the home board: the list says so, with the line above it", async () => {
  all = [ticket(SHOP, "Vases", "asks", MOSS)];
  await open();
  expect(get(".chatp-none")!.textContent).toBe("Nothing on Corner bakery needs you, and nothing is running there. A ticket you hand out shows here.");
  expect(get(".chatp-none")!.previousElementSibling === line()).toBe(true);
});

test("a question open in the full list goes back to the chat when its row is left out", async () => {
  await open();
  await click(line());
  setListed("shop/Vases");
  await settled();
  expect(listedNow()).toBe("shop/Vases");
  await click(line());
  expect(listedNow()).toBeNull();
});

test("the arrow keys reach the line above the first row", async () => {
  await open();
  const press = (key: string) => document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  get('[data-ticket="bakery/Hours"]')!.focus();
  press("ArrowUp");
  expect(document.activeElement === line()).toBe(true);
  press("ArrowDown");
  expect((document.activeElement as HTMLElement).dataset.ticket).toBe("bakery/Hours");
});

test("on a phone the button counts every board, the sheet starts with the own list, and a ticket comes back to the list it was opened from", async () => {
  await open(true);
  expect(get(".chat-jump .waiting-btn")!.textContent).toContain("4 need you");
  await click(get(".chat-jump .waiting-btn"));
  expect(get(".modal-title")!.textContent).toBe("Corner bakeryand what Pip started on other boards");
  expect([titles(), line()!.textContent]).toEqual([["Hours", "Roses", "Tags"], "2 more on other boards need you"]);
  await click(line());
  expect([get(".modal-title")!.textContent, needs()]).toEqual(["All ticketsEvery board", 4]);
  get('[data-ticket="shop/Vases"]')!.click();
  await until(() => !get(".modal"));
  await settled(50);
  cover(false);
  await until(() => get(".modal"));
  expect([get(".modal h3")!.textContent, line()!.textContent]).toEqual(["All tickets", "Back to Corner bakery"]);
});

test("on a phone the button stays when only other boards have tickets, and leads to them", async () => {
  all = [ticket(SHOP, "Vases", "asks", MOSS)];
  await open(true);
  await click(get(".chat-jump .waiting-btn"));
  expect([get(".modal h3")!.textContent, line()!.textContent]).toEqual(["Corner bakery", "1 on other boards needs you"]);
  await click(line());
  expect(titles()).toEqual(["Vases"]);
});
