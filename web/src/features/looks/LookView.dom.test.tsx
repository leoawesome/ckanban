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
/** How many times the look got the Inbox opened. */
let inboxOpens = 0;
beforeEach(() => { localStorage.clear(); inboxOpens = 0; userPages.clear(); });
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
      lookKey: use, board: "kanban", boardName: "kanban", tickets: [], doneUnloaded: 0, inbox: [],
      onOpenTicket: () => {}, onOpenInbox: () => { inboxOpens++; }, onOpenLooks: () => {},
      fallback: createElement("div", { id: "plain" }, "plain board"),
    }));
}
async function render() {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(createElement(Area)));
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

test("one tap gives one open: a later open in the same tap is ignored, even after focus moves into the look", async () => {
  pickLook(builtinKey("office"), "Office");
  await render();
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
