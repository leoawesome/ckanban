// LookView and the per-device look choice in a browser-like page (happy-dom): Board is the default, a removed look
// falls back to the board, a look that isn't ready in time, throws or needs a newer kit falls back with a note, one
// that navigates is switched off, one tap gives one open, the phone search shows again after a fallback, and a look
// that hung the page last time isn't started again. A look that isn't built in asks first (lookTrust.ts).
// React and the components load after the page exists (react-dom reads `window` when it loads), so they are imported
// below, not at the top.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());
globalThis.fetch = (async () => new Response("{}", { headers: { "content-type": "application/json" } })) as unknown as typeof fetch;

// builtin.ts uses Vite's import.meta.glob, which Bun doesn't have: these tests bring their own built-in looks.
const PAGE = "<p>look</p>";
mock.module("./builtin", () => ({
  BOARD_LOOK: { id: "board", name: "Board", description: "The plain columns" },
  BUILTIN_LOOKS: [
    { id: "office", name: "Office", description: "", kit: 1, load: async () => PAGE },
    { id: "future", name: "Future", description: "", kit: 99, load: async () => PAGE },
  ],
}));
// Pictures bake 3D loops (WebGL): not needed to start or stop a look.
mock.module("./useLookPictures", () => ({ useLookPictures: () => null }));
// The board's API: the user's looks in `userPages` (id -> page); any other is one the server no longer has.
const userPages = new Map<string, string>();
mock.module("./looksApi", () => ({
  listLooks: async () => ({ folder: "", guide: "", looks: [], more: 0 }),
  readLook: async (id: string) => {
    const html = userPages.get(id);
    if (html === undefined) throw new Error("not found");
    return { id, name: id === "night" ? "Night shift" : id, description: "", kit: 1, html };
  },
}));

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { LookArea, READY_MS } = await import("./LookView");
const choice = await import("./lookChoice");
const { BOARD, boardShowing, builtinKey, forgetLook, pickLook, useBoardShowing, useLookChoice, userKey } = choice;

let unmount: (() => void) | null = null;
/** How many times the look got the Inbox opened, and the tickets it opened, in order. */
let inboxOpens = 0;
let opened: string[] = [];
/** The tickets the page holds (App's list), for the look's opens. */
let pageTickets: Record<string, unknown>[] = [];
/** The moves the look got the board to make. */
let moved: [string, string, number][] = [];
/** Whether a board window is open over the look (App: a ticket or New ticket). */
let windowOpen = false;
let rerender: () => Promise<void> = async () => {};
/** Kit 5: the Done pages the board asked the server for ([offset, limit]), and the server's answer to the next one. */
let doneAsks: [number, number][] = [];
let doneUnloaded = 0;
let doneAnswer: () => Promise<{ tickets: unknown[]; doneTotal: number }> = async () => ({ tickets: [], doneTotal: 0 });
beforeEach(() => { localStorage.clear(); inboxOpens = 0; opened = []; moved = []; pageTickets = []; windowOpen = false; userPages.clear(); doneAsks = []; doneUnloaded = 0; doneAnswer = async () => ({ tickets: [], doneTotal: 0 }); });
afterEach(() => {
  unmount?.();
  unmount = null;
  document.body.innerHTML = "";
  localStorage.clear();
  choice.rereadLookChoice();
});

/** The board area as App draws it, plus what App reads to show the phone search. */
function Area() {
  const use = useLookChoice().use;
  const showing = useBoardShowing();
  return createElement("div", null,
    createElement("span", { id: "search" }, showing ? "board search" : "command search"),
    createElement(LookArea, {
      lookKey: use, board: "kanban", boardName: "kanban", tickets: pageTickets as never, doneUnloaded, inbox: [],
      onOpenTicket: (id: string) => { opened.push(id); }, onNewTicket: () => { opened.push("new"); },
      onMove: (id: string, status: string, order: number) => { moved.push([id, status, order]); }, windowOpen, onOpenInbox: () => { inboxOpens++; }, onOpenLooks: () => {},
      donePage: (offset: number, limit: number) => { doneAsks.push([offset, limit]); return doneAnswer() as never; },
      fallback: createElement("div", { id: "plain" }, "plain board"),
    }));
}
async function render() {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(createElement(Area)));
  rerender = () => act(async () => root.render(createElement(Area)));
  unmount = () => act(() => root.unmount());
  return host;
}
const settle = () => act(async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)); });
const note = () => document.querySelector(".look-note")?.textContent ?? null;
const plain = () => document.getElementById("plain") !== null;
const search = () => document.getElementById("search")?.textContent;
/** A note from the host frame, as frame.ts's prelude sends it. */
async function fromHost(m: Record<string, unknown>) {
  const f = document.querySelector("iframe");
  expect(f).not.toBeNull();
  await act(async () => { window.dispatchEvent(new MessageEvent("message", { data: { from: "host", ...m }, source: f!.contentWindow })); });
}

test("Board is the default on a new device, and a stored value that isn't a look key is ignored", async () => {
  expect(useLookChoiceNow().use).toBe(BOARD);
  localStorage.setItem("ckanban.look", "../../etc");
  choice.rereadLookChoice();
  expect(useLookChoiceNow().use).toBe(BOARD);
  await render();
  expect(plain()).toBe(true);
  expect(note()).toBeNull();
});

test("picking a look keeps it and makes it the switch's other side; forgetting it brings Board back", () => {
  pickLook(builtinKey("office"), "Office");
  expect(useLookChoiceNow()).toEqual({ use: "builtin:office", other: "builtin:office", otherName: "Office" });
  pickLook(BOARD);
  expect(useLookChoiceNow()).toEqual({ use: BOARD, other: "builtin:office", otherName: "Office" });
  pickLook(builtinKey("office"));
  forgetLook(builtinKey("office"));
  expect(useLookChoiceNow()).toEqual({ use: BOARD, other: null, otherName: "" });
});

test("a look that was removed falls back to the plain board with a note", async () => {
  pickLook(builtinKey("gone"), "Gone");
  await render();
  await settle();
  expect(plain()).toBe(true);
  expect(note()).toContain("isn't here any more");
  await act(async () => pickLook(userKey("mine"), "Mine"));
  await settle();
  expect(plain()).toBe(true);
  expect(note()).toContain("not found");
});

test("on phone, the board search shows again when a look falls back to the plain board", async () => {
  pickLook(builtinKey("gone"), "Gone");
  await render();
  await settle();
  expect(plain()).toBe(true);
  expect(boardShowing()).toBe(true);
  expect(search()).toBe("board search");
});

test("a running look hides the board search; picking Board shows it", async () => {
  pickLook(builtinKey("office"), "Office");
  await render();
  await settle();
  expect(document.querySelector("iframe")).not.toBeNull();
  expect(search()).toBe("command search");
  await act(async () => pickLook(BOARD));
  expect(search()).toBe("board search");
});

test("a look that doesn't say it's ready in time falls back", async () => {
  pickLook(builtinKey("office"), "Office");
  await render();
  await settle();
  expect(document.querySelector("iframe")).not.toBeNull();
  expect(plain()).toBe(false);
  await act(async () => { await new Promise((r) => setTimeout(r, READY_MS + 50)); });
  expect(plain()).toBe(true);
  expect(note()).toContain(`within ${READY_MS / 1000} seconds`);
  expect(search()).toBe("board search");
}, READY_MS + 3000);

test("a look that throws before it is ready falls back with the error", async () => {
  pickLook(builtinKey("office"), "Office");
  await render();
  await settle();
  await fromHost({ kind: "error", message: "boom" });
  expect(plain()).toBe(true);
  expect(note()).toContain("It stopped with an error: boom");
});

test("a look that navigates away falls back", async () => {
  pickLook(builtinKey("office"), "Office");
  await render();
  await settle();
  await fromHost({ kind: "reloaded" });
  expect(plain()).toBe(true);
  expect(note()).toContain("tried to leave its page");
});

test("a look that tries to leave its page is switched off until the user picks it again", async () => {
  pickLook(builtinKey("office"), "Office");
  await render();
  await settle();
  await fromHost({ kind: "reloaded" });
  // The choice is forgotten (Board, and the switch drops it), so the next board load doesn't start it again.
  expect(localStorage.getItem("ckanban.look")).toBe("board");
  expect(localStorage.getItem("ckanban.lookOther")).toBeNull();
  // The note stays and says why.
  expect(plain()).toBe(true);
  expect(note()).toContain("Office");
  expect(note()).toContain("switched off");
  expect(note()).toContain("tried to leave its page");
  // A reload shows the plain board, with no look started.
  unmount?.();
  choice.rereadLookChoice();
  await render();
  await settle();
  expect(document.querySelector("iframe")).toBeNull();
  expect(plain()).toBe(true);
  // Picking it again starts it.
  await act(async () => pickLook(builtinKey("office"), "Office"));
  await settle();
  expect(document.querySelector("iframe")).not.toBeNull();
  expect(note()).toBeNull();
});

test("a look that isn't built in gets one open per tap: a later open in the same tap is ignored, even after focus moves into the look", async () => {
  userPages.set("night", "<p>night</p>");
  pickLook(userKey("night"), "Night shift");
  await render();
  await settle();
  await act(async () => { button("Use it")!.click(); });
  await settle();
  await fromLook({ type: "ready" });
  const f = document.querySelector("iframe")!;
  const openMsg = (fresh: boolean) => act(async () => {
    window.dispatchEvent(new MessageEvent("message", { data: { from: "look", data: { type: "open", what: "inbox" }, tap: true, fresh }, source: f.contentWindow }));
  });
  await openMsg(true);
  expect(inboxOpens).toBe(1);
  // The look focuses itself again (the board window loses focus to the frame) and asks again, still inside the tap.
  const was = Date.now;
  Date.now = () => was() + 2000;
  try {
    f.focus();
    await act(async () => { window.dispatchEvent(new Event("blur")); await new Promise((r) => setTimeout(r, 5)); });
    await openMsg(false);
    expect(inboxOpens).toBe(1);
  } finally {
    Date.now = was;
  }
});

test("a look written for a newer kit isn't started; it gets the newer-kit note", async () => {
  pickLook(builtinKey("future"), "Future");
  await render();
  await settle();
  expect(document.querySelector("iframe")).toBeNull();
  expect(plain()).toBe(true);
  expect(note()).toContain("needs a newer board");
  expect(note()).toContain("look kit 99");
});

test("Try again starts the look again", async () => {
  pickLook(builtinKey("office"), "Office");
  await render();
  await settle();
  await fromHost({ kind: "error", message: "boom" });
  const again = [...document.querySelectorAll("button")].find((b) => b.textContent === "Try again");
  await act(async () => again!.click());
  await settle();
  expect(document.querySelector("iframe")).not.toBeNull();
  expect(note()).toBeNull();
});

/** A message from the look itself, as the host frame passes it on. */
async function fromLook(data: unknown) {
  const f = document.querySelector("iframe");
  await act(async () => { window.dispatchEvent(new MessageEvent("message", { data: { from: "look", data }, source: f!.contentWindow })); });
}
const starting = () => localStorage.getItem("ckanban.lookStarting");

/** A request from the look as the host frame passes it on, with the host's marks (tap: the user just tapped in the
 *  look; fresh: the first request since that tap began). */
async function asked(data: unknown, tap: boolean, fresh: boolean) {
  const f = document.querySelector("iframe");
  await act(async () => { window.dispatchEvent(new MessageEvent("message", { data: { from: "look", data, tap, fresh }, source: f!.contentWindow })); });
}
/** Lets time pass for the board's one-open-a-second gap. */
async function later(ms: number, run: () => Promise<void>) {
  const was = Date.now;
  Date.now = () => was() + ms;
  try { await run(); } finally { Date.now = was; }
}
const ticket = (id: string, status = "backlog", order = 1) => ({ id, title: id, status, order, main: true, tags: [] });

test("a built-in look opens on every tap: a second tap while the browser still counts the first one opens too", async () => {
  pageTickets = [ticket("t1"), ticket("t2")];
  pickLook(builtinKey("office"), "Office");
  await render();
  await settle();
  await fromLook({ type: "ready" });
  await asked({ type: "open", what: "ticket", id: "t1" }, true, true);
  expect(opened).toEqual(["t1"]);
  // The user closed it and taps the next fox two seconds later: the browser's tap mark is still on, so not fresh.
  await later(2000, () => asked({ type: "open", what: "ticket", id: "t2" }, true, false));
  expect(opened).toEqual(["t1", "t2"]);
  // Still no open without a tap, and none for an id the page doesn't hold.
  await later(4000, () => asked({ type: "open", what: "ticket", id: "t1" }, false, false));
  await later(6000, () => asked({ type: "open", what: "ticket", id: "nope" }, true, false));
  expect(opened).toEqual(["t1", "t2"]);
});

test("a starting look leaves a mark until it says ready", async () => {
  pickLook(builtinKey("office"), "Office");
  await render();
  await settle();
  expect(starting()).toBe("builtin:office");
  await fromLook({ type: "ready" });
  expect(document.querySelector(".look-wait")).toBeNull();
  expect(starting()).toBeNull();
});

test("switching back to Board while a look starts, or a fallback, clears the mark", async () => {
  pickLook(builtinKey("office"), "Office");
  await render();
  await settle();
  expect(starting()).toBe("builtin:office");
  await act(async () => pickLook(BOARD));
  expect(starting()).toBeNull();
  await act(async () => pickLook(builtinKey("office")));
  await settle();
  expect(starting()).toBe("builtin:office");
  await fromHost({ kind: "error", message: "boom" });
  expect(starting()).toBeNull();
});

test("a look that hung the page last time isn't started again after a reload; Try again starts it", async () => {
  // The last page froze while Office was starting: its mark is still there when the board loads again.
  localStorage.setItem("ckanban.look", "builtin:office");
  localStorage.setItem("ckanban.lookStarting", "builtin:office");
  choice.rereadLookChoice();
  await render();
  await settle();
  expect(document.querySelector("iframe")).toBeNull();
  expect(plain()).toBe(true);
  expect(note()).toContain("Office");
  expect(note()).toContain("stopped answering");
  expect(search()).toBe("board search");
  // Still marked, so the next reload falls back too.
  expect(starting()).toBe("builtin:office");
  const again = [...document.querySelectorAll("button")].find((b) => b.textContent === "Try again");
  await act(async () => again!.click());
  await settle();
  expect(document.querySelector("iframe")).not.toBeNull();
  await fromLook({ type: "ready" });
  expect(starting()).toBeNull();
});

test("a closed page clears the mark (only a page that froze keeps it)", async () => {
  pickLook(builtinKey("office"), "Office");
  await render();
  await settle();
  expect(starting()).toBe("builtin:office");
  window.dispatchEvent(new Event("pagehide"));
  expect(starting()).toBeNull();
});

function useLookChoiceNow() {
  let got: ReturnType<typeof useLookChoice> | null = null;
  function Probe() { got = useLookChoice(); return null; }
  const host = document.createElement("div");
  const root = createRoot(host);
  act(() => root.render(createElement(Probe)));
  act(() => root.unmount());
  return got!;
}

// Looks that aren't built in: the note over the plain board, Use it and Not now (lookTrust.ts).
const frame = () => document.querySelector("iframe");
const button = (label: string) => [...document.querySelectorAll(".look-note button")].find((b) => b.textContent === label) as HTMLButtonElement | undefined;
const tap = (label: string) => act(async () => { button(label)!.click(); });

test("a look that isn't built in gets no frame until Use it; then it runs", async () => {
  userPages.set("night", "<p>night v1</p>");
  pickLook(userKey("night"), "Night shift");
  await render();
  await settle();
  expect(frame()).toBeNull();
  expect(plain()).toBe(true);
  expect(search()).toBe("board search");
  expect(note()).toContain("Night shift isn't built in. A look can't change your board, but in Chrome it could send what it shows, like ticket titles, to the internet. Use it only if you or your Claude made it, or you have read it.");
  expect(document.querySelector(".look-note")!.getAttribute("role")).toBe("status");
  await tap("Use it");
  await settle();
  expect(frame()).not.toBeNull();
  expect(plain()).toBe(false);
  expect(note()).toBeNull();
});

test("Not now keeps the plain board, picks Board, and the look asks again when picked", async () => {
  userPages.set("night", "<p>night v1</p>");
  pickLook(userKey("night"), "Night shift");
  await render();
  await settle();
  await tap("Not now");
  await settle();
  expect(frame()).toBeNull();
  expect(plain()).toBe(true);
  expect(note()).toBeNull();
  expect(useLookChoiceNow()).toEqual({ use: BOARD, other: "user:night", otherName: "Night shift" });
  await act(async () => pickLook(userKey("night")));
  await settle();
  expect(frame()).toBeNull();
  expect(note()).toContain("isn't built in");
});

test("a built-in look never asks", async () => {
  pickLook(builtinKey("office"), "Office");
  await render();
  await settle();
  expect(frame()).not.toBeNull();
  expect(button("Use it")).toBeUndefined();
});

test("a remembered look asks first after a reload until it is allowed, then runs straight away", async () => {
  userPages.set("night", "<p>night v1</p>");
  localStorage.setItem("ckanban.look", "user:night");
  choice.rereadLookChoice();
  await render();
  await settle();
  expect(frame()).toBeNull();
  expect(note()).toContain("isn't built in");
  await tap("Use it");
  await settle();
  expect(frame()).not.toBeNull();
  // Reload: the same page was allowed, so it starts with no note.
  unmount!();
  document.body.innerHTML = "";
  choice.rereadLookChoice();
  await render();
  await settle();
  expect(frame()).not.toBeNull();
  expect(note()).toBeNull();
});

test("a changed page asks again with the changed words", async () => {
  userPages.set("night", "<p>night v1</p>");
  pickLook(userKey("night"), "Night shift");
  await render();
  await settle();
  await tap("Use it");
  await settle();
  expect(frame()).not.toBeNull();
  await act(async () => pickLook(BOARD));
  userPages.set("night", "<p>night v2, now sends titles out</p>");
  await act(async () => pickLook(userKey("night")));
  await settle();
  expect(frame()).toBeNull();
  expect(note()).toContain("Night shift changed since you last used it. A look can't change your board");
  expect(note()).not.toContain("isn't built in");
});

test("a look that isn't built in and tries to leave is switched off and asks again when picked", async () => {
  userPages.set("night", "<p>night v1</p>");
  pickLook(userKey("night"), "Night shift");
  await render();
  await settle();
  await tap("Use it");
  await settle();
  await fromHost({ kind: "reloaded" });
  expect(note()).toContain("tried to leave its page");
  expect(localStorage.getItem("ckanban.lookAllowed")).toBe("[]");
  await act(async () => pickLook(userKey("night"), "Night shift"));
  await settle();
  expect(frame()).toBeNull();
  expect(note()).toContain("isn't built in");
});

/** Messages the board sent into the frame (snapshots, pictures, the host's re-arm). */
function sentToFrame(): unknown[] {
  const got: unknown[] = [];
  const w = frame()!.contentWindow!;
  w.postMessage = ((m: unknown) => { got.push(m); }) as typeof w.postMessage;
  return got;
}

test("a look that isn't built in may open again once the window it opened is closed: the board re-arms the host frame", async () => {
  pageTickets = [ticket("t1"), ticket("t2")];
  userPages.set("night", "<p>night</p>");
  pickLook(userKey("night"), "Night shift");
  await render();
  await settle();
  await tap("Use it");
  await settle();
  await fromLook({ type: "ready" });
  const sent = sentToFrame();
  await asked({ type: "open", what: "ticket", id: "t1" }, true, true);
  expect(opened).toEqual(["t1"]);
  windowOpen = true;
  await rerender();
  expect(sent.some((m) => (m as { type?: string }).type === "ck-host-rearm")).toBe(false);
  windowOpen = false;
  await rerender();
  expect(sent.filter((m) => (m as { type?: string }).type === "ck-host-rearm").length).toBe(1);
  // A window closing that the look didn't open re-arms nothing.
  windowOpen = true;
  await rerender();
  windowOpen = false;
  await rerender();
  expect(sent.filter((m) => (m as { type?: string }).type === "ck-host-rearm").length).toBe(1);
});

test("New ticket: any look may open the New ticket window on a tap, under the open rule", async () => {
  pickLook(builtinKey("office"), "Office");
  await render();
  await settle();
  await fromLook({ type: "ready" });
  await asked({ type: "new" }, false, false);
  expect(opened).toEqual([]);
  await asked({ type: "new" }, true, false);
  expect(opened).toEqual(["new"]);
});

test("a built-in look moves a Backlog ticket like a drag on the board: reorder, Planning, Queued", async () => {
  pageTickets = [ticket("a", "backlog", 1), ticket("b", "backlog", 2), ticket("c", "backlog", 3), ticket("p", "planning", 5), ticket("r", "review", 1)];
  pickLook(builtinKey("office"), "Office");
  await render();
  await settle();
  await fromLook({ type: "ready" });
  // Without a tap: nothing.
  await asked({ type: "move", id: "c", to: "backlog", before: "a" }, false, false);
  expect(moved).toEqual([]);
  await asked({ type: "move", id: "c", to: "backlog", before: "a" }, true, false);
  expect(moved).toEqual([["c", "backlog", 0]]);
  await later(1000, () => asked({ type: "move", id: "a", to: "planning", before: null }, true, false));
  await later(2000, () => asked({ type: "move", id: "b", to: "ready" }, true, false));
  expect(moved.slice(1)).toEqual([["a", "planning", 6], ["b", "ready", 1]]);
  // Refused: a card that isn't in Backlog, another column, an id the page doesn't hold, a `before` outside Backlog.
  await later(3000, () => asked({ type: "move", id: "r", to: "planning" }, true, false));
  await later(4000, () => asked({ type: "move", id: "a", to: "done" }, true, false));
  await later(5000, () => asked({ type: "move", id: "a", to: "in_progress" }, true, false));
  await later(6000, () => asked({ type: "move", id: "zz", to: "ready" }, true, false));
  await later(7000, () => asked({ type: "move", id: "a", to: "backlog", before: "p" }, true, false));
  expect(moved.length).toBe(3);
});

test("a look that isn't built in can't move anything", async () => {
  pageTickets = [ticket("a", "backlog", 1)];
  userPages.set("night", "<p>night</p>");
  pickLook(userKey("night"), "Night shift");
  await render();
  await settle();
  await tap("Use it");
  await settle();
  await fromLook({ type: "ready" });
  await asked({ type: "move", id: "a", to: "ready" }, true, true);
  expect(moved).toEqual([]);
});

test("the board answers every move, so a look says Queued only after the board did it", async () => {
  pageTickets = [ticket("a", "backlog", 1), ticket("b", "backlog", 2), ticket("r", "review", 1)];
  pickLook(builtinKey("office"), "Office");
  await render();
  await settle();
  await fromLook({ type: "ready" });
  const sent = sentToFrame();
  const answers = () => sent.filter((m) => (m as { type?: string }).type === "moved");
  // Without the tap or drag mark: refused, and the look hears it (it puts the note back).
  await asked({ type: "move", id: "a", to: "ready", before: null }, false, false);
  expect(moved).toEqual([]);
  expect(answers()).toEqual([{ type: "moved", kit: 5, id: "a", to: "ready", ok: false, why: expect.any(String) }]);
  // Taken: the board moved it.
  await asked({ type: "move", id: "a", to: "ready", before: null }, true, false);
  expect(moved).toEqual([["a", "ready", 1]]);
  expect(answers()[1]).toEqual({ type: "moved", kit: 5, id: "a", to: "ready", ok: true, why: null });
  // A card that isn't in Backlog, and an id the page doesn't hold: refused, answered.
  await later(1000, () => asked({ type: "move", id: "r", to: "planning", before: null }, true, false));
  await later(2000, () => asked({ type: "move", id: "zz", to: "ready", before: null }, true, false));
  expect(answers().slice(2).map((m) => [(m as { id: unknown }).id, (m as { ok: boolean }).ok])).toEqual([["r", false], ["zz", false]]);
  expect(moved.length).toBe(1);
});

// Kit 5: a built-in look pages through Done; the board asks the server for that one page.
const doneTicket = (id: string) => ({ ...ticket(id, "done", 1), title: `Shipped ${id}` });
const pagedOf = (sent: unknown[]) => sent.filter((m) => (m as { type?: string }).type === "paged") as Record<string, unknown>[];

test("a built-in look gets page 2 of Done: one server page of 10, the items, the total and whether more follow", async () => {
  pickLook(builtinKey("office"), "Office");
  await render();
  await settle();
  await fromLook({ type: "ready" });
  doneAsks = []; // the board's own ask for the snapshot's newest shipped
  const sent = sentToFrame();
  doneAnswer = async () => ({ tickets: Array.from({ length: 10 }, (_, i) => doneTicket(`d${10 + i}`)), doneTotal: 25 });
  await fromLook({ type: "page", what: "done", page: 2 });
  await settle();
  expect(doneAsks).toEqual([[10, 10]]);
  const [a] = pagedOf(sent);
  expect(a).toMatchObject({ type: "paged", kit: 5, what: "done", page: 2, ok: true, why: null, total: 25, more: true });
  expect((a.items as unknown[]).length).toBe(10);
  expect((a.items as unknown[])[0]).toEqual({ id: "d10", title: "Shipped d10", feature: false });
  // The last page: no more.
  doneAnswer = async () => ({ tickets: [doneTicket("d20")], doneTotal: 21 });
  await fromLook({ type: "page", what: "done", page: 3 });
  await settle();
  expect(pagedOf(sent)[1]).toMatchObject({ page: 3, ok: true, total: 21, more: false });
  // Not a page: refused without asking the server.
  await fromLook({ type: "page", what: "done", page: 0 });
  await fromLook({ type: "page", what: "done", page: 1.5 });
  await fromLook({ type: "page", what: "review", page: 1 });
  await settle();
  expect(doneAsks.length).toBe(2);
  expect(pagedOf(sent).slice(2).map((m) => [m.page, m.ok])).toEqual([[null, false], [null, false], [1, false]]);
});

test("a look that isn't built in can't page through Done: refused, and the server isn't asked for it", async () => {
  userPages.set("night", "<p>night</p>");
  pickLook(userKey("night"), "Night shift");
  await render();
  await settle();
  await tap("Use it");
  await settle();
  await fromLook({ type: "ready" });
  doneAsks = []; // the board's own ask for the snapshot's newest shipped
  const sent = sentToFrame();
  doneAnswer = async () => ({ tickets: [doneTicket("d1")], doneTotal: 1 });
  await asked({ type: "page", what: "done", page: 1 }, true, true);
  await settle();
  expect(doneAsks).toEqual([]);
  expect(pagedOf(sent)).toEqual([{ type: "paged", kit: 5, what: "done", page: 1, ok: false, why: expect.any(String), items: [], total: 0, more: false }]);
  // So a Done ticket the board doesn't hold doesn't open for it either.
  await asked({ type: "open", what: "ticket", id: "d1" }, true, true);
  expect(opened).toEqual([]);
});

test("a ticket from a Done page opens even though the board hasn't loaded it; an id never sent doesn't", async () => {
  pickLook(builtinKey("office"), "Office");
  await render();
  await settle();
  await fromLook({ type: "ready" });
  await asked({ type: "open", what: "ticket", id: "old1" }, true, true);
  expect(opened).toEqual([]);
  doneAnswer = async () => ({ tickets: [doneTicket("old1"), doneTicket("old2")], doneTotal: 1402 });
  await fromLook({ type: "page", what: "done", page: 140 });
  await settle();
  await later(1000, () => asked({ type: "open", what: "ticket", id: "old1" }, true, true));
  await later(2000, () => asked({ type: "open", what: "chat", id: "old2" }, true, true));
  await later(3000, () => asked({ type: "open", what: "ticket", id: "old3" }, true, true));
  expect(opened).toEqual(["old1", "old2"]);
  // A paged id isn't one the look can move.
  await later(4000, () => asked({ type: "move", id: "old1", to: "ready", before: null }, true, false));
  expect(moved).toEqual([]);
});

test("the board keeps only the last 50 paged ids: an id from a page asked long ago no longer opens", async () => {
  pickLook(builtinKey("office"), "Office");
  await render();
  await settle();
  await fromLook({ type: "ready" });
  for (let p = 1; p <= 6; p++) {
    doneAnswer = async () => ({ tickets: Array.from({ length: 10 }, (_, i) => doneTicket(`p${p}_${i}`)), doneTotal: 60 });
    await fromLook({ type: "page", what: "done", page: p });
    await settle();
  }
  await later(1000, () => asked({ type: "open", what: "ticket", id: "p1_0" }, true, true));
  await later(2000, () => asked({ type: "open", what: "ticket", id: "p2_0" }, true, true));
  expect(opened).toEqual(["p2_0"]);
});

test("one page at a time: a second ask while one is out is answered busy, and works once the first comes back", async () => {
  pickLook(builtinKey("office"), "Office");
  await render();
  await settle();
  await fromLook({ type: "ready" });
  doneAsks = []; // the board's own ask for the snapshot's newest shipped
  const sent = sentToFrame();
  let release: () => void = () => {};
  doneAnswer = () => new Promise((res) => { release = () => res({ tickets: [doneTicket("d1")], doneTotal: 1 }); });
  await fromLook({ type: "page", what: "done", page: 1 });
  await fromLook({ type: "page", what: "done", page: 2 });
  expect(doneAsks).toEqual([[0, 10]]);
  expect(pagedOf(sent)).toEqual([expect.objectContaining({ page: 2, ok: false, why: expect.stringContaining("Still getting") })]);
  await act(async () => { release(); });
  await settle();
  expect(pagedOf(sent)[1]).toMatchObject({ page: 1, ok: true, items: [{ id: "d1", title: "Shipped d1", feature: false }] });
  // A failed page is answered too, and frees the next ask.
  doneAnswer = async () => { throw new Error("offline"); };
  await fromLook({ type: "page", what: "done", page: 2 });
  await settle();
  expect(pagedOf(sent)[2]).toMatchObject({ page: 2, ok: false, items: [] });
  doneAnswer = async () => ({ tickets: [], doneTotal: 1 });
  await fromLook({ type: "page", what: "done", page: 2 });
  await settle();
  expect(pagedOf(sent)[3]).toMatchObject({ page: 2, ok: true, items: [], more: false });
});

// The snapshot's newest shipped: the server's first Done page, also while the board's Done column is folded.
const recentOf = (sent: unknown[]) => {
  const boards = sent.filter((m) => (m as { type?: string }).type === "board") as { done: { count: number; recent: { id: string }[] } }[];
  return boards[boards.length - 1]?.done;
};
/** Past the gap between two snapshots (SEND_GAP_MS). */
const nextSend = () => act(async () => { await new Promise((r) => setTimeout(r, 300)); });
const shipped = (id: string, order: number) => ({ ...ticket(id, "done", order), title: `Shipped ${id}` });
const serverPage = (ids: number[], doneTotal: number) => async () => ({ tickets: ids.map((i) => shipped(`d${i}`, i)), doneTotal });

test("Done folded: the snapshot's newest shipped are the server's first Done page, in its order, not the stray ones held", async () => {
  // The page holds two old finished tickets (a family's); the server has ten newer ones above them.
  pageTickets = [shipped("old1", 500), shipped("old2", 600), ticket("t1", "review")];
  doneUnloaded = 1400;
  doneAnswer = serverPage([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 1402);
  userPages.set("night", "<p>night</p>");
  pickLook(userKey("night"), "Night shift");
  await render();
  await settle();
  expect(doneAsks).toEqual([]); // no look is shown yet
  await tap("Use it");
  await settle();
  const sent = sentToFrame();
  await fromLook({ type: "ready" });
  await nextSend();
  expect(recentOf(sent)!.recent.map((x) => x.id)).toEqual(["d1", "d2", "d3", "d4", "d5", "d6", "d7", "d8", "d9", "d10"]);
  expect(doneAsks).toEqual([[0, 10]]);
  expect(recentOf(sent)!.count).toBe(1402);
  // What the snapshot shows opens, though the page doesn't hold it.
  await asked({ type: "open", what: "ticket", id: "d3" }, true, true);
  expect(opened).toEqual(["d3"]);
});

test("the newest shipped are asked again when a ticket ships, one ask at a time, and not on other updates", async () => {
  pageTickets = [shipped("old1", 500), ticket("t1", "review", 0)];
  doneUnloaded = 1400;
  doneAnswer = serverPage([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 1401);
  pickLook(builtinKey("office"), "Office");
  await render();
  await settle();
  const sent = sentToFrame();
  await fromLook({ type: "ready" });
  await nextSend();
  expect(doneAsks.length).toBe(1);
  // Another ticket changes: no ask.
  pageTickets = [...pageTickets, ticket("t2", "in_progress")];
  await rerender();
  await settle();
  expect(doneAsks.length).toBe(1);
  // t1 ships: it is on top at once, while the board asks again.
  let release: () => void = () => {};
  doneAnswer = () => new Promise((res) => { release = () => res({ tickets: [shipped("t1", 0), ...[1, 2, 3, 4, 5, 6, 7, 8, 9].map((i) => shipped(`d${i}`, i))], doneTotal: 1402 }); });
  pageTickets = pageTickets.map((x) => (x.id === "t1" ? shipped("t1", 0) : x));
  await rerender();
  await nextSend();
  expect(doneAsks.length).toBe(2);
  expect(recentOf(sent)!.recent.map((x) => x.id).slice(0, 3)).toEqual(["t1", "d1", "d2"]);
  // Two more finish elsewhere while that ask is out: one more ask, after it.
  doneUnloaded = 1401;
  await rerender();
  doneUnloaded = 1402;
  await rerender();
  await settle();
  expect(doneAsks.length).toBe(2);
  const free = release;
  doneAnswer = serverPage([-2, -1, 1, 2, 3, 4, 5, 6, 7, 8], 1404);
  await act(async () => { free(); });
  await nextSend();
  expect(doneAsks.length).toBe(3);
  expect(recentOf(sent)!.recent.map((x) => x.id).slice(0, 4)).toEqual(["d-2", "d-1", "t1", "d1"]);
});

test("a failed ask for the newest shipped keeps the last good list", async () => {
  pageTickets = [shipped("old1", 500)];
  doneUnloaded = 1400;
  // The first ask fails: the snapshot shows what the page holds.
  doneAnswer = async () => { throw new Error("offline"); };
  pickLook(builtinKey("office"), "Office");
  await render();
  await settle();
  const sent = sentToFrame();
  await fromLook({ type: "ready" });
  await nextSend();
  expect(recentOf(sent)!.recent.map((x) => x.id)).toEqual(["old1"]);
  doneAnswer = serverPage([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 1402);
  doneUnloaded = 1401;
  await rerender();
  await nextSend();
  expect(recentOf(sent)!.recent[0].id).toBe("d1");
  doneAnswer = async () => { throw new Error("offline"); };
  doneUnloaded = 1402;
  await rerender();
  await nextSend();
  expect(doneAsks.length).toBe(3);
  expect(recentOf(sent)!.count).toBe(1403);
  expect(recentOf(sent)!.recent.map((x) => x.id)).toEqual(["d1", "d2", "d3", "d4", "d5", "d6", "d7", "d8", "d9", "d10"]);
});
