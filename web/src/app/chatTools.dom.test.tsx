// The Chat page on a computer has no top bar: its plan use and ⋯ stand under the teammates, or in the icon column while those aren't on screen; a panel left open on the
// board waits out of sight, and the keys of what isn't there do nothing.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { settled, until as wait } from "../lib/pageWait";

GlobalRegistrator.register({ url: "http://localhost:4000/#/~chat" });
afterAll(() => GlobalRegistrator.unregister());
Object.assign(globalThis, { EventSource: class { addEventListener() {} close() {} } });
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
const { createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { resetBackEntries } = await import("./backEntry");
const { App } = await import("./App");

const PIP = "a".repeat(32);
const at = new Date().toISOString();
const ticket = { id: "t_one", title: "Opal", status: "review", tags: [], createdAt: at, updatedAt: at, body: "" };
const pip = { bot: PIP, handle: "pip", label: "Pip", does: "", main: true, running: false, last: { at, from: "teammate", text: "Hello" }, fresh: 0 };
const never = () => new Promise<Response>(() => {});
let answers: Record<string, () => Response | Promise<Response>>;

const get = <T extends HTMLElement = HTMLElement>(s: string) => document.querySelector<T>(s);
const press = (key: string, init: KeyboardEventInit = {}) => {
  const e = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  document.body.dispatchEvent(e);
  return e;
};
const go = async (key: string, there: string) => { press("g"); press(key); await wait(() => get(there)); await settled(30); };
const panel = () => !!get(".side-panels:not([hidden])");
const names = (s: string) => [...document.querySelectorAll(`${s} [role=menuitem] .menu-label`)].map((e) => e.textContent);
const TODAY = ["Snippets", "Sent messages", "Connections", "Browsers", "Phone access", "Notifications", "Keyboard shortcuts", "Report a bug"];

const original = globalThis.fetch;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  resetBackEntries();
  localStorage.clear();
  answers = {
    "/api/profiles": () => Response.json([{ slug: "east", name: "east", path: "/east" }]),
    "/api/chat-page": () => Response.json({ on: true, home: "east", homeName: "east", chats: [pip], fresh: 0 }),
    "/api/chat-page/tickets": () => Response.json({ tickets: [] }),
    [`/api/chat-page/chats/${PIP}`]: () => Response.json({ bot: PIP, home: "east", chat: null, older: null, tickets: {}, entries: [] }),
    "/api/profiles/east/tickets": () => Response.json({ tickets: [ticket], doneTotal: 0 }),
    "/api/profiles/east/files": () => Response.json({ entries: [] }),
  };
  globalThis.fetch = (async (path: string) => (answers[new URL(path, location.href).pathname] ?? never)()) as unknown as typeof fetch;
});
afterEach(() => { root.unmount(); document.body.innerHTML = ""; globalThis.fetch = original; });
const start = async (there: string, width = 1440, hash = "#/~chat") => {
  window.happyDOM.setInnerWidth(width);
  history.pushState(null, "", hash);
  root = createRoot(document.body.appendChild(document.createElement("div")));
  root.render(createElement(App));
  await wait(() => get(there));
  await settled(30);
};

test("a wide window: Inbox in the icon column, plan use and ⋯ in a row under the teammates", async () => {
  await start(".chatp-mates .chatp-foot");
  expect(get(".topbar")).toBeNull();
  expect(get(".rail-browser, .rail-more")).toBeNull();
  expect(document.querySelectorAll('button[aria-label^="Inbox"]')).toHaveLength(1);
  expect(get(".rail-chat + .rail-inbox")).not.toBeNull();

  get(".chatp-foot .more-btn")!.click();
  await wait(() => get(".chatp-foot [role=menu]"));
  expect(names(".chatp-foot")).toEqual(TODAY);
  press("Escape");
  await wait(() => !get("[role=menu]"));
  get(".chatp-foot .usage-pill")!.click();
  await wait(() => get(".chatp-foot .usage-pop"));
  press("Escape");
  await wait(() => !get(".usage-pop"));
  get(".rail-inbox")!.click();
  await wait(() => get(".phone-inbox"));
  expect(get(".topbar")).not.toBeNull();
});

test("a narrow window: Browser and ⋯ in the icon column, plan use first in the menu; under the teammates once they show", async () => {
  await start(".rail .more-btn", 1100);
  expect(document.querySelectorAll('button[aria-label^="Inbox"]')).toHaveLength(1);
  expect([get(".topbar"), get(".chatp-foot"), get(".rail .usage-pill")]).toEqual([null, null, null]);
  expect([...document.querySelectorAll(".rail button")].map((b) => b.getAttribute("aria-label")!.split(",")[0]).slice(-3)).toEqual(["Browser", "More", "Board settings"]);
  get(".rail .more-btn")!.click();
  await wait(() => get(".rail [role=menu]"));
  expect(names(".rail")).toEqual(["Plan usage", ...TODAY]);
  get(".rail [role=menuitem]")!.click();
  await wait(() => get(".rail .usage-pop"));
  expect(document.activeElement).toBe(get(".rail .more-btn"));
  press("Escape");
  await wait(() => !get(".usage-pop"));
  get(".chatp-other")!.click();
  await wait(() => get(".chatp.side-mates .chatp-foot"));
  expect(get(".rail-browser, .rail-more")).toBeNull();
  expect(document.querySelectorAll('button[aria-label^="Inbox"]')).toHaveLength(1);
  expect(get(".rail-chat + .rail-inbox")).not.toBeNull();
});

for (const [width, there] of [[1440, ".chatp-foot .usage-pop"], [1100, ".rail .usage-pop"]] as const) {
  test(`G then U opens plan use from its place at ${width}px, once: the board doesn't open it again`, async () => {
    await start(width === 1440 ? ".chatp-foot" : ".rail .more-btn", width);
    await go("u", there);
    press("Escape");
    await wait(() => !get(".usage-pop"));
    await go("b", ".topbar");
    expect(get(".usage-pop")).toBeNull();
    await go("h", ".chatp");
    expect(get(".usage-pop")).toBeNull();
  });
}

test("the keys of the board picker, Terminal and Files do nothing here, and no list promises them", async () => {
  await start(".chatp-foot");
  press("b", { metaKey: true }); press("b"); press("f"); press("`", { ctrlKey: true });
  await settled(40);
  expect([get(".board-switcher"), panel(), !!get(".chatp")]).toEqual([null, false, true]);
  expect(get(".hint-legend")!.textContent).not.toContain("B ");
  const list = async () => {
    press("?");
    await wait(() => get(".shortcuts"));
    const rows = [...document.querySelectorAll(".shortcut-row dd")].map((e) => e.textContent!).filter((t) => /Switch board|panel:|Files panel|In the panel/.test(t));
    press("Escape");
    await wait(() => !get(".shortcuts"));
    return rows.length;
  };
  expect(await list()).toBe(0);
  press("k", { metaKey: true });
  await wait(() => get(".cmdbar"));
  expect(get(".cmdbar")!.textContent).not.toMatch(/Open terminal|Open files/);
  press("Escape");
  await wait(() => !get(".cmdbar"));
  await go("b", ".board.bento");
  expect(await list()).toBe(5);
  press("b", { metaKey: true });
  await wait(() => get(".board-switcher"));
});

test("a panel left open on the board is hidden here and back on the board, by the icon column and by Back", async () => {
  await start(".board.bento", 1440, "#/east");
  press("f");
  await wait(panel);
  for (const back of [() => press("g") && press("b"), () => history.back()]) {
    [...document.querySelectorAll<HTMLElement>(".rail-item")].find((b) => b.getAttribute("aria-label")?.startsWith("Chat"))!.click();
    await wait(() => get(".chatp") && !get(".topbar"));
    expect(panel()).toBe(false);
    expect(get(".app")!.style.getPropertyValue("--right-cover")).toBe("0px");
    press("Escape");
    await settled(20);
    back();
    await wait(() => get(".board.bento") && get(".topbar"));
    expect(panel()).toBe(true);
  }
});

test("no number on Board and Chat while the Chat page shows: its columns say it, and the names keep it", async () => {
  answers["/api/chat-page"] = () => Response.json({ on: true, home: "east", homeName: "east", chats: [{ ...pip, fresh: 2 }], fresh: 2 });
  await start(".chatp-foot");
  const board = () => [get(".rail-board .rail-badge")?.textContent, get(".rail-chat .rail-badge")?.textContent];
  expect(board()).toEqual([undefined, undefined]);
  await wait(() => get(".rail-board")!.getAttribute("aria-label") === "Board, 1 ticket needs you");
  expect(get(".rail-chat")!.getAttribute("aria-label")).toStartWith("Chat, 2");
  await go("m", ".team-page .mem-tools");
  expect(board()).toEqual([undefined, "2"]);
});

test("three columns from a 1280px window on, one side from 1279px", async () => {
  await start(".chatp.wide", 1280);
  root.unmount();
  document.body.innerHTML = "";
  await start(".chatp.narrow", 1279);
});

test("a waiting restart has a line above the row, in a narrow window under both columns", async () => {
  answers["/api/restart"] = () => Response.json({ pending: true, waiting: 3, mode: "quiet" });
  await start(".chatp-mates > .chatp-note", 1440);
  expect(get(".chatp-note")!.textContent).toBe("Restart waiting · 3 running");
  expect(get(".chatp-note")!.nextElementSibling).toBe(get(".chatp-foot"));
  root.unmount();
  document.body.innerHTML = "";
  await start(".chatp.narrow > .chatp-note", 1100);
});

test("Inbox and ⋯ are there while boards or chats load, when they can't, and without a teammate", async () => {
  const there = () => [!!get(".rail-inbox"), !!get(".rail .more-btn"), get(".topbar")];
  const again = () => { root.unmount(); document.body.innerHTML = ""; resetBackEntries(); };
  const boards = answers["/api/profiles"];
  answers["/api/profiles"] = never;
  await start(".rail .more-btn");
  expect(there()).toEqual([true, true, null]);
  again();
  answers["/api/profiles"] = boards;
  for (const bad of [never, () => Response.json({ error: "no" }, { status: 500 })]) {
    answers["/api/chat-page"] = bad;
    await start(".rail .more-btn");
    expect(there()).toEqual([true, true, null]);
    again();
  }
  answers["/api/chat-page"] = () => Response.json({ on: true, home: "east", homeName: "east", chats: [], fresh: 0 });
  await start(".chatp-empty");
  expect([!!get(".chatp-foot .more-btn"), get(".topbar")]).toEqual([true, null]);
});

test("a message's page and one without a board have the bar, and a phone has neither row nor column", async () => {
  await start(".chatp-foot");
  location.hash = "#/~messages/m_1";
  await wait(() => get(".messages-page"));
  expect([!!get(".topbar"), get(".chatp-foot"), get(".rail-more")]).toEqual([true, null, null]);
  root.unmount();
  document.body.innerHTML = "";
  resetBackEntries();
  const boards = answers["/api/profiles"];
  // Without any board it is the same page, with the icon column.
  answers["/api/profiles"] = () => Response.json([]);
  await start(".chatp-foot");
  expect([get(".topbar"), get(".rail-more"), !!get(".rail-chat")]).toEqual([null, null, true]);
  root.unmount();
  document.body.innerHTML = "";
  resetBackEntries();
  answers["/api/profiles"] = boards;
  await start(".chatp-directory", 390);
  expect([get(".chatp-foot"), get(".rail"), !!get(".app.chat-route > .topbar")]).toEqual([null, null, true]);
});

test("Settings shows that teammate's own page: Team knows teammates by their permanent id", async () => {
  answers["/api/profiles/east/teammates"] = () => Response.json({ default: PIP, teammates: [
    { name: PIP, handle: "pip", label: "Pip", does: "Bakes", isDefault: true, canWork: true, runsOn: { ai: "claude", aiName: "Claude" } },
  ] });
  const settings = ".chatp-who [aria-label=\"Pip's settings\"]";
  await start(settings, 800);
  get(settings)!.click();
  await wait(() => get(".tp-title") ?? [...document.querySelectorAll("main p")].find((p) => p.textContent!.includes("isn’t on this board")));
  await settled(30);
  expect(get(".tp-title")?.textContent).toStartWith("Pip");
  expect(get(".tp-hd")?.textContent).toContain("@pip");
  expect(get('.tp-side [aria-selected="true"]')?.textContent).toBe("Settings");
  expect(get(".tp-side")?.textContent).toContain("only teammate");
  expect(get(".tp-side .danger-text")).toBeNull();
});

test("phone Chat keeps its top row above restart and folder notices", async () => {
  answers["/api/restart"] = () => Response.json({ pending: true, waiting: 3, mode: "quiet" });
  answers["/api/profiles"] = () => Response.json([{ slug: "east", name: "east", path: "/east", pathExists: false }]);
  await start(".chatp-top", 390);
  const strip = get(".restart-strip")!;
  expect(strip.textContent).toBe("Restart waiting · 3 running");
  for (const notice of [strip, get(".banner.warn")!]) {
    expect(get(".chatp-top")!.compareDocumentPosition(notice) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  }
});

for (const home of ["east", null]) test(`phone: Chat with no teammate ${home ? "offers Team" : "offers the first teammate"}`, async () => {
  answers["/api/chat-page"] = () => Response.json({ on: true, home, chats: [], fresh: 0 });
  await start(".chatp-empty", 390);
  expect(get(".chatp-top")?.textContent).toBe("Chat");
  expect(get(".chatp-empty b")?.textContent).toBe("No teammate yet");
  expect(get(".chatp-empty button")?.textContent).toBe(home ? "Open Team" : "Add a teammate");
  expect(get(".chatp-chat .composer")).toBeNull();
});
