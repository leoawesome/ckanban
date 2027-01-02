// New ticket cut off by a reload: the next one on that board opens with the words. A "reload" here is what the browser
// sends (pagehide, then hidden), then the old form's tree dropped without its own closing, and a new page's start.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import type { SharedForm } from "./useShareIn";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, EventSource: class { close() {} addEventListener() {} } });
afterAll(() => GlobalRegistrator.unregister());
globalThis.fetch = (async () => new Response("", { status: 404 })) as unknown as typeof fetch;
const { act, createElement, useState } = await import("react");
const { createRoot } = await import("react-dom/client");
const { NewTicketDialog } = await import("./NewTicketDialog");
const { useShareIn } = await import("./useShareIn");

const PIP = "a".repeat(32);
const mates = { default: PIP, teammates: [{
  name: PIP, botId: PIP, handle: "pip", label: "Pip", does: "", face: null, aiOf: null,
  runsOn: { ai: "claude", aiName: "Claude", model: null, effort: null, modelLabel: null },
  scope: "global", gallery: null, canWork: true, isDefault: true, why: null, restsTill: null,
}] } as never;
const find = <T extends HTMLElement = HTMLElement>(s: string) => document.querySelector<T>(s);
const button = (text: string) => [...document.querySelectorAll("button")].filter((b) => b.textContent!.startsWith(text)).at(-1)!;
const press = (text: string) => act(async () => { button(text).focus(); button(text).click(); });
const type = (s: string, value: string) => act(async () => {
  const box = find(s)!;
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(box), "value")!.set!.call(box, value);
  box.dispatchEvent(new Event("input", { bubbles: true }));
});
const words = () => [find<HTMLInputElement>("#new-ticket-title")!.value, find<HTMLTextAreaElement>("#new-ticket-note")!.value];

let visible = "visible";
let app = false;
let down = false;
let waiting = "";
let create: () => Promise<void> = async () => {};
let go: { open(board?: string): void; form: SharedForm | null; ask: ReturnType<typeof useShareIn>["ask"] };
function Page({ initial }: { initial?: { title: string; body: string } }) {
  const [board, setBoard] = useState<string | null>(null);
  const share = useShareIn(!board, (b) => setBoard(b ?? "red"), { page: { on: false, home: null, homeName: null, fresh: 0, chats: [] }, down, board: "red", chat() {} });
  waiting = share.message;
  go = { open: (b = "red") => setBoard(b), form: share.form, ask: share.ask };
  const close = () => { share.done(); setBoard(null); };
  return board && createElement(NewTicketDialog, { key: board, slug: board, mates, initial: share.form ?? initial, shared: share.form?.shared,
    onAddMate() {}, onSetup() {}, onClose: close, onCreate: async () => { await create(); close(); } });
}
let root: ReturnType<typeof createRoot> | null = null;
const load = (props = {}) => act(async () => {
  root = createRoot(document.body.appendChild(document.createElement("div")));
  root.render(createElement(Page, props));
});
const open = (board?: string) => act(async () => go.open(board));
const sight = (state: "visible" | "hidden") => { visible = state; document.dispatchEvent(new Event("visibilitychange")); };
/** The tab's page goes, as in a browser: nothing of React's own clean-up reaches the store. */
async function unload(how: "reload" | "killed" = "reload") {
  await act(async () => {
    if (how === "reload") window.dispatchEvent(new Event("pagehide"));
    sight("hidden");
  });
  const saved = localStorage.getItem("ckanban.shareDraft");
  await act(async () => root!.unmount());
  if (saved) localStorage.setItem("ckanban.shareDraft", saved);
  document.body.replaceChildren();
  visible = "visible";
}
const reload = async (how?: "killed") => { await unload(how); await load(); };
const otherTab = () => sessionStorage.clear();

beforeEach(() => {
  visible = "visible";
  down = false;
  app = false;
  create = async () => {};
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visible });
  window.matchMedia = ((q: string) => ({ matches: q.includes("standalone") && app, addEventListener() {}, removeEventListener() {} })) as never;
});
afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  document.body.replaceChildren();
  localStorage.clear();
  sessionStorage.clear();
  history.replaceState(null, "", "/");
  setSystemTime();
  delete (globalThis as { caches?: unknown }).caches;
});
async function write(title = "Bread", body = "Three loaves", board = "red") {
  await load();
  await open(board);
  await type("#new-ticket-title", title);
  await type("#new-ticket-note", body);
}

test("after a reload the next New ticket has the words and says so; it doesn't open by itself", async () => {
  await write();
  expect(find(".new-ticket-kept")).toBeNull();
  await reload();
  expect(find(".new-ticket-modal")).toBeNull();
  await open();
  expect(words()).toEqual(["Bread", "Three loaves"]);
  expect(find(".new-ticket-kept")!.textContent).toBe("Kept from beforeStart empty");
  expect(find("#new-ticket-title")!.getAttribute("aria-describedby")).toBe("new-ticket-kept");
  expect(find("#new-ticket-shared")).toBeNull();
  // And once more, reloaded with the kept words open.
  await reload();
  await open();
  expect(words()).toEqual(["Bread", "Three loaves"]);
});

test("words kept without a title come back without one, and can be saved", async () => {
  await write("");
  await reload();
  await open();
  expect(words()).toEqual(["", "Three loaves"]);
  expect(button("Save for later").disabled).toBe(false);
});

test("a phone that ends the page out of sight, without a word, keeps them too", async () => {
  await write();
  await reload("killed");
  await open();
  expect(words()).toEqual(["Bread", "Three loaves"]);
});

test("attached files come back; an upload cut off with the page doesn't", async () => {
  const picture = `![image](/api/attachments/${"b".repeat(32)}.png)`;
  await write("Bread", `${picture}\n![uploading image 7…]()`);
  await reload();
  await open();
  expect(document.querySelectorAll(".draft-photo")).toHaveLength(1);
  expect(button("Start empty")).toBeTruthy();
  expect(find("#new-ticket-lost")!.textContent).toBe("1 photo didn't get up. Add it again.");
  expect(find("#new-ticket-title")!.getAttribute("aria-describedby")).toContain("new-ticket-lost");
  // Reloaded again without adding it: still said. Started empty: not any more.
  await reload();
  await open();
  expect(find("#new-ticket-lost")).not.toBeNull();
  await press("Start empty");
  expect(find("#new-ticket-lost")).toBeNull();
});

test("a ticket that was only pictures on their way still says what is missing", async () => {
  await write("", "![uploading image 1…]()\n![uploading image 2…]()");
  await reload();
  await open();
  expect(find("#new-ticket-lost")!.textContent).toBe("2 photos didn't get up. Add them again.");
});

test("a saved ticket never comes back, not even when the page goes while it is being saved", async () => {
  await write();
  await press("Save for later");
  expect(find(".new-ticket-modal")).toBeNull();
  await reload();
  await open();
  expect(words()).toEqual(["", ""]);
  await type("#new-ticket-title", "Cake");
  create = () => new Promise(() => {});
  await press("Save for later");
  await reload();
  await open();
  expect(words()).toEqual(["", ""]);
});

// Without a clear answer the words are kept another way: app/unsentTicket.dom.test.tsx.
test("a save the board refused keeps the words", async () => {
  await write();
  create = async () => { throw Object.assign(new Error("no"), { status: 400, body: { error: "no" } }); };
  await press("Save for later");
  await reload();
  await open();
  expect(words()).toEqual(["Bread", "Three loaves"]);
});

test("a kept ticket that is saved or discarded is gone", async () => {
  for (const end of ["save", "discard"]) {
    await write();
    await reload();
    await open();
    if (end === "save") await press("Save for later");
    else {
      await act(async () => find('.new-ticket-modal [aria-label="Close"]')!.click());
      expect(find(".confirm")!.textContent).toContain("Discard draft?");
      await press("Discard");
    }
    expect(find(".new-ticket-modal")).toBeNull();
    await reload();
    await open();
    expect(words()).toEqual(["", ""]);
    expect(find(".new-ticket-kept")).toBeNull();
    await act(async () => root!.unmount());
    document.body.replaceChildren();
  }
});

test("Start empty: the words are gone for good and the title has the focus", async () => {
  await write();
  await reload();
  await open();
  await press("Start empty");
  expect(find(".confirm")).toBeNull();
  expect(words()).toEqual(["", ""]);
  expect(find(".new-ticket-kept")).toBeNull();
  expect(document.activeElement === find("#new-ticket-title")).toBe(true);
  await reload();
  await open();
  expect(words()).toEqual(["", ""]);
});

test("Start empty asks first when the kept words were changed", async () => {
  await write();
  await reload();
  await open();
  await type("#new-ticket-note", "Three loaves and a cake");
  await press("Start empty");
  expect(find(".confirm")!.textContent).toContain("Discard draft?");
  await press("Cancel");
  expect(words()).toEqual(["Bread", "Three loaves and a cake"]);
  await press("Start empty");
  await press("Discard");
  expect(words()).toEqual(["", ""]);
  expect(document.activeElement === find("#new-ticket-title")).toBe(true);
});

test("each board has its own: another board's waits, also when a second one is cut off", async () => {
  await write();
  await reload();
  await open("blue");
  expect(words()).toEqual(["", ""]);
  await type("#new-ticket-title", "Blue one");
  await reload();
  await open("red");
  expect(words()).toEqual(["Bread", "Three loaves"]);
  await reload();
  await open("blue");
  expect(words()).toEqual(["Blue one", ""]);
});

test("after an hour nothing comes back, and nothing stays stored", async () => {
  await write();
  await unload();
  setSystemTime(new Date(Date.now() + 60 * 60 * 1000 + 1000));
  await load();
  expect(localStorage.getItem("ckanban.shareDraft")).toBeNull();
  await open();
  expect(words()).toEqual(["", ""]);
});

test("a form still open in another tab isn't offered here, and closing this one leaves its words", async () => {
  await write();
  await act(async () => sight("hidden"));
  const theirs = localStorage.getItem("ckanban.shareDraft")!;
  // The other tab: its own storage of the tab, the same shared one.
  await act(async () => root!.unmount());
  document.body.replaceChildren();
  localStorage.setItem("ckanban.shareDraft", theirs);
  otherTab();
  visible = "visible";
  await load();
  await open();
  expect(words()).toEqual(["", ""]);
  await act(async () => find('.new-ticket-modal [aria-label="Close"]')!.click());
  expect(localStorage.getItem("ckanban.shareDraft")).toBe(theirs);
});

test("a tab that was closed leaves its words to the next one", async () => {
  await write();
  await unload();
  otherTab();
  await load();
  await open();
  expect(words()).toEqual(["Bread", "Three loaves"]);
});

test("a ticket that opens filled in shows its own words; the kept ones wait", async () => {
  await write();
  await unload();
  await load({ initial: { title: "Suggested", body: "" } });
  await open();
  expect(words()).toEqual(["Suggested", ""]);
  expect(find(".new-ticket-kept")).toBeNull();
  await press("Save for later");
  await reload();
  await open();
  expect(words()).toEqual(["Bread", "Three loaves"]);
});

/** Android's Share waiting in the worker's store (public/sw.js). */
async function shared(text: string) {
  const id = `${Date.now()}-00000000-0000-4000-8000-000000000000`;
  const entries = new Map([[`/share-target/${id}`, new Response(JSON.stringify({ title: "", text, url: "", files: [], more: 0 }))]]);
  Object.assign(globalThis, { caches: { has: async () => true, open: async () => ({
    put: async (k: string, v: Response) => entries.set(k, v), match: async (k: string) => entries.get(k)?.clone(), delete: async (k: string) => entries.delete(k), keys: async () => [],
  }) } });
  app = true;
  history.replaceState(null, "", `/?share=${id}`);
  await load();
  await act(async () => { await new Promise((r) => setTimeout(r, 5)); });
}

test("a share finds the ticket it cut off and asks; without one it opens by itself", async () => {
  await write();
  await unload();
  await shared("Buy flour");
  expect(go.ask!.title).toBe("Bread");
  expect(find(".new-ticket-modal")).toBeNull();
  await act(async () => go.ask!.add());
  expect(words()[0]).toBe("Bread");
  expect(words()[1]).toContain("Three loaves\n\nShared from another app:\n> Buy flour");
  await act(async () => root!.unmount());
  document.body.replaceChildren();
  localStorage.clear();
  await shared("Buy eggs");
  expect(go.ask).toBeNull();
  expect(words()[1]).toContain("> Buy eggs");
  expect(find(".new-ticket-kept")).toBeNull();
});

test("a share's question left without an answer keeps the unsaved ticket, for the next New ticket and the next share", async () => {
  await write();
  await unload();
  await shared("Buy flour");
  expect(go.ask!.title).toBe("Bread");
  // The app is closed over the question.
  await unload();
  await shared("Buy eggs");
  expect(go.ask!.title).toBe("Bread");
  await reload();
  expect(go.ask!.title).toBe("Bread");
  await act(async () => go.ask!.keep());
  expect(go.ask).toBeNull();
  expect(words()).toEqual(["Bread", "Three loaves"]);
  expect(find("#new-ticket-shared")).toBeNull();
});

test("an answered question leaves nothing kept once its form is discarded", async () => {
  await write();
  await unload();
  await shared("Buy flour");
  await act(async () => go.ask!.keep());
  expect(words()).toEqual(["Bread", "Three loaves"]);
  expect(localStorage.getItem("ckanban.shareDraft")).toBeNull();
});

test("shared words kept over a reload still say so and wait a second in front; emptied, they don't", async () => {
  document.hasFocus = () => true;
  await shared("Buy flour");
  expect(find("#new-ticket-shared")).toBeTruthy();
  await type("#new-ticket-title", "Mine");
  await reload();
  await open();
  expect(words()[1]).toContain("> Buy flour");
  expect(find("#new-ticket-shared")).toBeTruthy();
  expect(find("#new-ticket-title")!.getAttribute("aria-describedby")).toBe("new-ticket-kept new-ticket-shared");
  expect(button("Save for later").disabled).toBe(true);
  await act(async () => { await new Promise((r) => setTimeout(r, 1050)); });
  expect(button("Save for later").disabled).toBe(false);
  await reload();
  await open();
  await press("Start empty");
  expect(find("#new-ticket-shared")).toBeNull();
  await type("#new-ticket-title", "My own");
  expect(button("Save for later").disabled).toBe(false);
});

test("an unreachable board leaves the share waiting until the board answers", async () => {
  down = true;
  await shared("Buy bread");
  expect(waiting).toContain("on this phone for up to an hour");
  expect(find("#new-ticket-title")).toBeNull();
  down = false;
  await act(async () => root!.render(createElement(Page)));
  expect(words()[1]).toContain("> Buy bread");
});
