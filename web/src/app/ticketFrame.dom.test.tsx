// The board's own page as the ticket beside the chat: only the ticket, its own Back, and what it tells the page around it.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { PANEL_LEAVE_MS } from "../lib/motion";
import { settled, until as wait } from "../lib/pageWait";

GlobalRegistrator.register({ url: "http://localhost:4000/#/east/t_one" });
afterAll(() => GlobalRegistrator.unregister());
Object.assign(globalThis, { EventSource: class { addEventListener() {} close() {} } });
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
const { createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { App } = await import("./App");
const { FRAME_ATTR, IN_FRAME, closeFramedTicket, inTicketFrame, leaveTicketFrame } = await import("./ticketFrame");
const { clickAfterDone } = await import("../hooks/useSafeClear");
const { notQuiet } = await import("./newVersion");
const { asideKey, draftKey, save } = await import("../lib/drafts");

window.happyDOM.setInnerWidth(440);
const get = <T extends HTMLElement = HTMLElement>(s: string) => document.querySelector<T>(s);
const shown = () => get(".drawer-wrap .pw-title")?.textContent ?? null;
type Say = { do: string; n: number; [k: string]: unknown };
const said: Say[] = [];
/** The page around the frame. */
const outer = { postMessage: (m: { say: Say }, origin: string) => { expect(origin).toBe("http://localhost:4000"); said.push(m.say); } };
const tell = (say: object, over: object = {}) => window.dispatchEvent(new MessageEvent("message", { data: { ckanban: "ckanban-ticket", say }, origin: "http://localhost:4000", source: outer as unknown as Window, ...over }));
const last = (what: string) => said.filter((s) => s.do === what).at(-1);
const element = document.createElement("iframe");
const own = { parent: window.parent, frameElement: window.frameElement };
const frame = (on: boolean) => {
  Object.defineProperty(window, "parent", { configurable: true, value: on ? outer : own.parent });
  Object.defineProperty(window, "frameElement", { configurable: true, value: on ? element : own.frameElement });
};

const original = globalThis.fetch;
let root: ReturnType<typeof createRoot>;
/** What was saved: "board/id" and the change. */
const saves: [string, Record<string, unknown>][] = [];
let there: Record<string, { id: string; title: string }[]>;
beforeEach(() => {
  said.length = saves.length = 0;
  localStorage.setItem("ckanban.lastProfile", "east");
  element.setAttribute(FRAME_ATTR, "");
  document.title = "outer";
  // One id on two boards.
  there = { east: [{ id: "t_one", title: "Opening hours" }, { id: "t_two", title: "Gift wrap" }], west: [{ id: "t_one", title: "Rose boxes" }] };
  history.replaceState(null, "", "#/east/t_one");
  const day = new Date().toISOString();
  globalThis.fetch = (async (path: string, init?: RequestInit) => {
    const url = new URL(path, location.href);
    const board = /profiles\/(\w+)/.exec(url.pathname)?.[1] ?? "";
    if (url.pathname === "/api/profiles") return Response.json(["east", "west"].map((slug) => ({ slug, name: slug, path: `/${slug}` })));
    if (url.pathname === "/api/tickets/lookup") return Response.json({ tickets: { t_gone: { board: "west", boardName: "Flower shop", title: "Vases" } } });
    const one = /\/tickets\/(\w+)$/.exec(url.pathname)?.[1];
    if (one && init?.method === "PATCH") {
      const change = JSON.parse(String(init.body));
      saves.push([`${board}/${one}`, change]);
      return Response.json({ ...there[board].find((t) => t.id === one), tags: [], createdAt: day, updatedAt: day, body: "", ...change });
    }
    if (url.pathname.endsWith("/tickets") && url.searchParams.has("ids")) return Response.json({ tickets: [], doneTotal: 0 });
    if (url.pathname.endsWith("/tickets")) return Response.json({ tickets: there[board].map((t) => ({ ...t, status: "review", tags: [], createdAt: day, updatedAt: day, body: "" })), doneTotal: 0 });
    if (url.pathname.endsWith("/teammates")) return Response.json({ coreAgent: "pip", coreRevision: 1, boardOverride: null, default: "pip", legacyOwners: [], jobs: [], teammates: [], needsFirst: true });
    return new Promise(() => {});
  }) as unknown as typeof fetch;
});
const start = async () => {
  root = createRoot(document.body.appendChild(document.createElement("div")));
  root.render(createElement(App));
};
afterEach(() => {
  root?.unmount();
  leaveTicketFrame();
  frame(false);
  document.body.innerHTML = "";
  globalThis.fetch = original;
});

test("only the board's own frame gets the mode: not a page by itself, in another site's frame or in another frame", () => {
  expect(inTicketFrame()).toBe(false);
  frame(true);
  expect(inTicketFrame()).toBe(true);
  element.removeAttribute(FRAME_ATTR);
  expect(inTicketFrame()).toBe(false);
  // Another site around it: the browser hides the element.
  Object.defineProperty(window, "frameElement", { configurable: true, value: null });
  expect(inTicketFrame()).toBe(false);
});

test("only the ticket shows, and nothing of the board around it", async () => {
  frame(true);
  await start();
  await wait(() => shown() === "Opening hours");
  await settled(100);
  expect(document.documentElement.hasAttribute(IN_FRAME)).toBe(true);
  expect([".topbar", ".phone-nav", ".rail", ".board", ".banner", ".ai-stack", ".push-prompt", "h1", ".modal"].filter(get)).toEqual([]);
  expect(document.title).toBe("outer");
  expect(said[0]).toMatchObject({ do: "shows", board: "east", id: "t_one", n: 0, first: true });
  expect(last("shows")).toMatchObject({ title: "Opening hours" });
  // The board's own keys belong to the page around it.
  for (const key of ["n", "?", "b", "g", "t"]) document.body.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  await settled(50);
  expect([get(".modal"), get(".goto"), shown()]).toEqual([null, null, "Opening hours"]);
});

test("⌘K asks the page around it for its search, also while typing; a terminal keeps it", async () => {
  frame(true);
  await start();
  await wait(() => shown() === "Opening hours");
  await settled(100);
  const press = (el: Element, over: object = { metaKey: true }) => {
    const e = new KeyboardEvent("keydown", { key: "k", bubbles: true, cancelable: true, ...over });
    el.dispatchEvent(e);
    return e.defaultPrevented;
  };
  const asked = () => said.filter((s) => s.do === "search").length;
  const field = get(".drawer-wrap .panel")!.appendChild(document.createElement("textarea"));
  expect([press(field), press(document.body, { ctrlKey: true }), asked()]).toEqual([true, true, 2]);
  // The search took the keyboard, and Esc gives it to the frame, which browsers then leave on nothing.
  field.focus();
  press(field);
  field.blur();
  window.dispatchEvent(new Event("focus"));
  expect(document.activeElement).toBe(field);
  field.blur();
  window.dispatchEvent(new Event("focus"));
  expect(document.activeElement).toBe(document.body);
  said.length = 0;
  press(field);
  press(field);
  const term = document.body.appendChild(document.createElement("div"));
  term.className = "xterm";
  expect([press(term), press(field, {}), press(field, { metaKey: true, shiftKey: true }), asked()]).toEqual([false, false, false, 2]);
  expect(get(".cmdbar")).toBeNull();
});

test("the page around it opens another board's ticket with the same id, with no entry in the window's history", async () => {
  frame(true);
  const depth = history.length;
  await start();
  await wait(() => shown() === "Opening hours");
  tell({ do: "open", n: 1, board: "west", id: "t_one" });
  await wait(() => shown() === "Rose boxes");
  expect(last("shows")).toMatchObject({ board: "west", id: "t_one", n: 1 });
  expect(localStorage.getItem("ckanban.lastProfile")).toBe("east");
  tell({ do: "close", n: 2 });
  await wait(() => last("closed")?.n === 2);
  expect(shown()).toBeNull();
  leaveTicketFrame();
  expect(history.length).toBe(depth);
});

async function expectStillOpen(board: string, id: string, title: string) {
  await wait(() => shown() === title || last("closed"));
  expect([location.hash, shown(), last("closed")]).toEqual([`#/${board}/${id}`, title, undefined]);
}

test("a queued close leaves the next ticket open", async () => {
  frame(true);
  await start();
  await wait(() => shown() === "Opening hours");
  closeFramedTicket("east", "t_one");
  tell({ do: "open", n: 1, board: "west", id: "t_one" });
  await expectStillOpen("west", "t_one", "Rose boxes");
});

for (const [board, id, title] of [["west", "t_one", "Rose boxes"], ["east", "t_two", "Gift wrap"]]) {
  test(`a late Mark done slide-out leaves ${board}/${id} open`, async () => {
    frame(true);
    Object.assign(element, { toasts: { toast: () => {}, dismiss: () => {} } });
    await start();
    await wait(() => shown() === "Opening hours");
    const button = (name: string) => wait(() => [...document.querySelectorAll<HTMLElement>("button, [role^=menuitem], [role=option]")].find((b) => b.textContent?.trim().startsWith(name)));
    (await button("Need me")).click();
    const done = await button("Mark done");
    const real = globalThis.setTimeout;
    const originalWindowTimer = window.setTimeout;
    let finish: (() => void) | undefined;
    try {
      const timer = (fn: () => void, ms?: number, ...args: unknown[]) => {
        if (ms !== PANEL_LEAVE_MS) return real(fn, ms, ...args);
        finish = fn;
        return real(() => {}, 0);
      };
      Object.assign(globalThis, { setTimeout: timer });
      Object.assign(window, { setTimeout: timer });
      done.click();
      await wait(() => finish && saves.length);
    } finally {
      globalThis.setTimeout = real;
      window.setTimeout = originalWindowTimer;
    }
    expect(saves[0][1].status).toBe("done");
    // The address changes before React can unmount the old drawer and cancel its timer.
    tell({ do: "open", n: 1, board, id });
    finish!();
    // Mark done guards the whole page against double clicks, including the next test.
    await wait(() => {
      let ready = false;
      clickAfterDone(() => { ready = true; });
      return ready;
    });
    await expectStillOpen(board, id, title);
  });
}

test("another window, another site and other messages are not listened to", async () => {
  frame(true);
  await start();
  await wait(() => shown() === "Opening hours");
  const say = { do: "open", n: 1, board: "west", id: "t_one" };
  tell(say, { source: window });
  tell(say, { origin: "http://elsewhere.example" });
  tell(say, { data: { say } });
  await settled(50);
  expect(shown()).toBe("Opening hours");
});

test("a link opens a ticket in the same place, Back returns to the one before, then Esc closes", async () => {
  frame(true);
  await start();
  await wait(() => shown() === "Opening hours");
  // Its header has no ‹ until the page around it says where that leads.
  expect(get(".head-back")).toBeNull();
  expect(last("head")).toBeUndefined();
  tell({ do: "around", back: "All tickets", full: false, only: false, bar: false });
  await wait(() => last("head")?.on);
  expect([get(".head-back")!.textContent!.trim(), get(".head-full")!.getAttribute("aria-label")]).toEqual(["All tickets", "Full screen"]);
  get(".head-back")!.click();
  get(".head-full")!.click();
  expect([!!last("back"), !!last("full"), shown()]).toEqual([true, true, "Opening hours"]);
  tell({ do: "around", back: "Chat", full: true, only: true, bar: false });
  await wait(() => get(".head-back")!.textContent!.trim() === "Chat");
  expect(get(".head-full")).toBeNull();
  tell({ do: "around", back: "Chat", full: true, only: false, bar: true });
  await wait(() => !get(".head-back"));
  tell({ do: "around", back: "All tickets", full: false, only: false, bar: false });
  const link = get(".panel")!.appendChild(document.createElement("a"));
  link.href = "#/west/t_one";
  link.click();
  await wait(() => shown() === "Rose boxes" && get(".head-back")?.textContent!.trim() === "Back");
  expect(get(".head-back")!.getAttribute("aria-label")).toBe("Back to the ticket before");
  // One ticket's header after another's: the bar around it never came back.
  expect(said.filter((s) => s.do === "head").map((s) => s.on)).toEqual([true]);
  get(".head-back")!.click();
  await wait(() => shown() === "Opening hours");
  expect(last("closed")).toBeUndefined();
  document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  await wait(() => last("closed"));
  expect(shown()).toBeNull();
});

test("a ticket that isn't there says so, and only offers one with this id on another board", async () => {
  frame(true);
  history.replaceState(null, "", "#/east/t_gone");
  await start();
  const gone = await wait(() => get(".framed-gone button"));
  expect(get(".framed-gone")!.textContent).toContain("isn’t here any more");
  expect(gone.textContent).toBe("Open “Vases” on Flower shop");
  expect(last("shows")).toMatchObject({ board: "east", id: "t_gone" });
});

test("a new version waits for words typed in the ticket beside the chat", () => {
  const around = document.body.appendChild(document.createElement("iframe"));
  around.setAttribute(FRAME_ATTR, "");
  Object.defineProperty(around, "contentWindow", { value: { ckNotQuiet: () => "words in a field" } });
  expect(notQuiet(Date.now() + 120_000)).toBe("words in a field");
});

test("Mark done shows its Undo on the page around it, and Undo still works with another board's ticket open", async () => {
  frame(true);
  const outside: { undo?: () => void }[] = [];
  Object.assign(element, { toasts: { toast: (_: unknown, opts?: { action?: { run: () => void } }) => outside.push({ undo: opts?.action?.run }), dismiss: () => {} } });
  await start();
  await wait(() => shown() === "Opening hours");
  const press = async (name: string) => (await wait(() => [...document.querySelectorAll<HTMLElement>("button, [role^=menuitem], [role=option]")].find((b) => b.textContent?.trim().startsWith(name)))).click();
  await press("Need me");
  await press("Mark done");
  await wait(() => outside.length);
  expect([saves[0][0], saves[0][1].status, get(".toast")]).toEqual(["east/t_one", "done", null]);
  tell({ do: "open", n: 1, board: "west", id: "t_one" });
  await wait(() => shown() === "Rose boxes");
  outside[0].undo!();
  await wait(() => saves.length === 2);
  expect([saves[1][0], saves[1][1].status, shown()]).toEqual(["east/t_one", "review", "Rose boxes"]);
});

// The side chat opens inside its ticket, in the frame itself: the page around it never takes that for a closed ticket.
for (const [where, width, how] of [["the narrow column", 440, "aside-over"], ["the whole window", 1300, "aside-beside"]] as const) test(`A side question in ${where}: it opens in its ticket, its answer goes in the ticket's box, and it goes with the ticket`, async () => {
  const day = new Date().toISOString();
  Object.assign(there.east[0], { status: "in_progress", running: true, sessionId: "s" });
  const side = { id: "side1", title: "What is left?", face: "teammate:pip", side: { ticketId: "t_one", title: "Opening hours", at: day }, createdAt: day, updatedAt: day, started: true };
  const others = globalThis.fetch;
  globalThis.fetch = (async (path: string, init?: RequestInit) => {
    const url = new URL(path, location.href);
    const at = url.pathname;
    if (at.endsWith("/chats") && init?.method === "POST") return Response.json(side, { status: 201 });
    if (at.endsWith("/chats")) return Response.json({ chats: [side], next: null });
    if (at.endsWith("/chats/side1/conversation")) return Response.json({ start: 0, entries: [{ uuid: "q", role: "user", kind: "text", text: "What is left?", at: day }, { uuid: "a", role: "assistant", kind: "text", text: "Two rows.", at: day }] });
    if (at.endsWith("/conversation")) return Response.json({ start: 0, entries: [] });
    if (at.endsWith("/teammates")) return Response.json({ coreAgent: "pip", coreRevision: 1, boardOverride: null, default: "pip", legacyOwners: [], jobs: [], teammates: [{ name: "pip", prompt: "", isDefault: true }], needsFirst: false });
    if (at.endsWith("/floating-ais")) return Response.json({ ais: [{ id: "teammate:pip", teammate: "pip", name: "pip", floating: true }] });
    return others(path, init);
  }) as unknown as typeof fetch;
  save(localStorage, draftKey("east", "t_one"), { typed: "What is left?" });
  save(localStorage, asideKey("east", "t_one"), true);
  window.happyDOM.setInnerWidth(width);
  try {
    frame(true);
    await start();
    await wait(() => !!get(".aside-pill"));
    const answered = () => wait(() => /Two rows\./.test(get(".qc-side")?.textContent ?? ""));
    const ask = async () => {
      get(".panel-main .go-btn.send")!.click();
      await answered();
      await settled(50);
      expect([shown(), !!get(`.panel-body.${how}`), !!get(".ai-stack"), last("closed")]).toEqual(["Opening hours", true, false, undefined]);
    };
    const again = async () => {
      const box = get<HTMLTextAreaElement>(".panel-main .composer textarea")!;
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, "/aside And now?");
      box.dispatchEvent(new Event("input", { bubbles: true }));
      await wait(() => !!get(".aside-pill"));
      await ask();
    };
    await ask();
    [...document.querySelectorAll<HTMLButtonElement>(".qc-side button")].find((b) => b.textContent === "Add to ticket chat")!.click();
    await wait(() => /> Two rows\./.test(get<HTMLTextAreaElement>(".panel-main .composer textarea")?.value ?? ""));
    expect([shown(), get(".qc-side"), last("closed")]).toEqual(["Opening hours", null, undefined]);
    // Esc closes the side question, not the ticket.
    await again();
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await wait(() => !get(".qc-side"));
    await settled(50);
    expect([shown(), last("closed")]).toEqual(["Opening hours", undefined]);
    // Another ticket opens without it.
    await again();
    tell({ do: "open", n: 2, board: "east", id: "t_two" });
    await wait(() => shown() === "Gift wrap");
    await settled(50);
    expect(get(".qc-side")).toBeNull();
    tell({ do: "close", n: 3 });
    await wait(() => last("closed")?.n === 3);
  } finally {
    window.happyDOM.setInnerWidth(440);
  }
});
