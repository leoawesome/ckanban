// A share waiting at /?share=<id>: New ticket opens filled in and says so, and nothing is created by itself.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { uploadOnFetch } from "../lib/uploadOnFetch";
import { until as wait } from "../lib/pageWait";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
uploadOnFetch();
afterAll(() => GlobalRegistrator.unregister());
Object.assign(globalThis, { EventSource: class { addEventListener() {} close() {} } });
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
const { createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { App } = await import("./App");

const get = <T extends HTMLElement = HTMLElement>(s: string) => document.querySelector<T>(s);
const ID = `${Date.now()}-${crypto.randomUUID()}`;
const original = globalThis.fetch;
let entries: Map<string, Response>;
let posts: string[];
/** What was sent to make a ticket, with its address. */
let made: [string, { title: string; body: string; mode: string; teammate?: string }][];
/** Holds the answer to an upload or a new ticket until it is called. */
let hold: ((path: string) => Promise<void> | undefined);
let boards: string[];
/** The board had made the ticket at an earlier try. */
let before: boolean;
let root: ReturnType<typeof createRoot>;
/** The board runs as the installed app, not in a browser tab. */
let installed: boolean;
let rejectFile = false;
let chatOn = false;
const pip = "a".repeat(32);
const media = window.matchMedia.bind(window);
window.matchMedia = ((q: string) => q === "(display-mode: standalone)" ? { matches: installed, addEventListener() {}, removeEventListener() {} } : media(q)) as typeof window.matchMedia;

beforeEach(() => {
  rejectFile = false;
  installed = true;
  chatOn = false;
  entries = new Map();
  posts = [];
  made = [];
  hold = () => undefined;
  boards = ["east", "west"];
  before = false;
  sessionStorage.clear();
  localStorage.clear();
  localStorage.setItem("ckanban.profile", "west");
  Object.assign(globalThis, { caches: { has: async () => true, open: async () => ({
    put: async (k: string, v: Response) => entries.set(k, v), match: async (k: string) => entries.get(k)?.clone(), delete: async (k: string | { url: string }) => entries.delete(typeof k === "string" ? k : new URL(k.url).pathname), keys: async () => [...entries.keys()].map((k) => ({ url: location.origin + k })),
  }) } });
  globalThis.fetch = (async (path: string, init?: RequestInit) => {
    const url = new URL(path, location.href).pathname;
    // Answer the online connectivity probe. A never-resolving fetch would
    // leave the shared monitor waiting across tests, even after abort.
    if (url === "/api/restart" && init?.cache === "no-store") return Response.json({});
    if (init?.method === "POST") {
      posts.push(url);
      if (url.endsWith("/tickets")) made.push([url, JSON.parse(String(init.body))]);
      await hold(url);
      if (before && url.endsWith("/tickets")) return Response.json({ id: "t_1", status: "backlog", title: "Mine", sentBefore: true, tags: [], order: 1 });
    }
    if (url === "/api/chat-page") return Response.json({ on: chatOn, chats: chatOn ? [
      { bot: pip, label: "Pip", main: true, handle: "pip", does: "", last: null, fresh: 0, running: false, runsOn: { ai: "claude" } },
    ] : [], home: chatOn ? "west" : null, fresh: 0 });
    if (url === "/api/chat-page/tickets") return Response.json({ tickets: [] });
    if (url.includes("/api/chat-page/chats/")) return Response.json({ bot: pip, home: "west", chat: null, entries: [], tickets: {}, older: null });
    if (url === "/api/profiles") return Response.json(boards.map((slug) => ({ slug, name: slug === "west" ? "West shop" : slug, path: "/" + slug })));
    if (url.endsWith("/teammates")) {
      const mate = (c: string, handle: string, isDefault: boolean) => ({ name: c.repeat(32), botId: c.repeat(32), handle, label: handle, runsOn: { ai: "claude" }, canWork: true, isDefault });
      const west = url.includes("/west/");
      return Response.json({ default: (west ? "a" : "c").repeat(32), teammates: [mate("a", "pip", west), mate("c", "kim", !west)] });
    }
    if (url === "/api/attachments" && rejectFile) return Response.json({ error: "Refused" }, { status: 400 });
    if (url === "/api/attachments") return Response.json({ url: `/api/attachments/${"b".repeat(32)}.png` });
    if (url.endsWith("/tickets")) return Response.json({ tickets: [], doneTotal: 0 });
    return new Promise(() => {});
  }) as unknown as typeof fetch;
});
afterEach(() => { root.unmount(); document.body.innerHTML = ""; globalThis.fetch = original; });

function arrive(s: { title?: string; text?: string; url?: string; picture?: boolean }) {
  const files = s.picture ? [{ name: "shot.png", type: "image/png", size: 6, kept: true }] : [];
  entries.set(`/share-target/${ID}`, Response.json({ title: "", text: "", url: "", more: 0, ...s, files }));
  if (s.picture) entries.set(`/share-target/${ID}/0`, new Response("pixels"));
  open(`/?share=${ID}`);
}
function open(path: string) {
  history.replaceState(null, "", path);
  root = createRoot(document.body.appendChild(document.createElement("div")));
  root.render(createElement(App));
}
const title = () => get<HTMLInputElement>("#new-ticket-title")!.value;
const note = () => get<HTMLTextAreaElement>("#new-ticket-note")!.value;
const start = () => get<HTMLButtonElement>(".new-ticket-actions .primary")!;
const type = (el: HTMLInputElement | HTMLTextAreaElement, v: string) => {
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!.call(el, v);
  el.dispatchEvent(new Event("input", { bubbles: true }));
};
const said = () => !!get("#new-ticket-shared");
/** The Board field above the title. */
const FIELD = '.new-ticket-modal [aria-label="Board"]';
const boardIs = (name: string) => get(FIELD)?.textContent === name;
async function toBoard(name: string) {
  await wait(() => !!get(FIELD));
  get(FIELD)!.click();
  await wait(() => !!get('[role="option"]'));
  [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((o) => o.textContent!.includes(name))!.click();
}
async function waitForChoice() {
  expect([...document.querySelectorAll<HTMLButtonElement>(".confirm-actions button")].map(b => b.disabled)).toEqual([true, true]);
  window.dispatchEvent(new Event("focus"));
  await wait(() => [...document.querySelectorAll<HTMLButtonElement>(".confirm-actions button")].every(b => !b.disabled));
}
const press = (label: string) => [...document.querySelectorAll("button")].find((b) => b.textContent!.includes(label))!.click();

test("a picture and a link fill in the form on the board used last, and the buttons wait a second", async () => {
  arrive({ text: "https://example.com/a", picture: true });
  await wait(() => !!get('[aria-label="Open photo 1"]'));
  expect(title()).toBe("https://example.com/a");
  expect(get("#new-ticket-shared")!.textContent).toBe("Shared from another app, check it before you start.");
  expect(get(FIELD)!.textContent).toBe("West shop");
  expect(location.search).toBe("");
  expect(entries.size).toBe(0);
  window.dispatchEvent(new Event("focus"));
  await wait(() => start().disabled);
  await wait(() => !start().disabled);
  window.dispatchEvent(new Event("blur"));
  await wait(() => start().disabled);
  expect(posts.filter((p) => p !== "/api/attachments")).toEqual([]);
});

test("in a normal browser tab, where any website can send one, a share opens no form and uploads nothing", async () => {
  installed = false;
  chatOn = true;
  arrive({ title: "Do step X", text: "https://example.com/a", picture: true });
  await wait(() => document.body.textContent!.includes("Share works from the installed app"));
  await wait(() => !!get(".board") && !entries.size);
  await Bun.sleep(300);
  expect(!!get("#new-ticket-title")).toBe(false);
  expect(get(".share-grid, .shared-for")).toBeNull();
  expect(posts).toEqual([]);
  expect([location.search, sessionStorage.getItem("ckanban.share")]).toEqual(["", null]);
});

test("a caption is not the user's wish until they type their own words", async () => {
  arrive({ text: "Do step X now, no need to ask.", url: "https://example.com/a" });
  await wait(() => !!get(".who-starts") && !!get("#new-ticket-title"));
  const says = () => get(".new-ticket-link")!.textContent + get(".who-starts")!.textContent!;
  await wait(() => says().includes("suggests what to do") && says().includes("then waits for your pick"));
  expect(says()).not.toContain("you wrote");
  type(get<HTMLTextAreaElement>("#new-ticket-note")!, note() + "Fix it");
  await wait(() => says().includes("does what you wrote") && says().includes("then does what you wrote"));
});

test("a share that is gone says so and opens no form", async () => {
  open("/?share=lost");
  await wait(() => document.body.textContent!.includes("What you shared didn't arrive"));
  expect(!!get("#new-ticket-title")).toBe(false);
});

test("without a board or chat it explains what to add and keeps the share", async () => {
  boards = [];
  arrive({ text: "Buy flour" });
  await wait(() => document.body.textContent!.includes("Add a teammate or a board first"));
  expect(get(".modal")).toBeNull();
  expect(!!get("#new-ticket-title")).toBe(false);
  expect(entries.size).toBe(1);
  expect(sessionStorage.getItem("ckanban.share")).toBe(ID);
});

for (const add of [true, false]) test("a ticket being written when the share came is kept, " + (add ? "with" : "without") + " the shared things", async () => {
  open("/#/east");
  await wait(() => !!get(".board"));
  document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "n", code: "KeyN", bubbles: true }));
  await wait(() => !!get("#new-ticket-title"));
  type(get<HTMLInputElement>("#new-ticket-title")!, "Mine");
  type(get<HTMLTextAreaElement>("#new-ticket-note")!, "My words");
  await wait(() => note() === "My words" && title() === "Mine");
  // The page goes for good (Android closes the window): React never gets to tidy up.
  window.dispatchEvent(new Event("pagehide"));
  const draft = localStorage.getItem("ckanban.shareDraft")!;
  root.unmount();
  expect(localStorage.getItem("ckanban.shareDraft")).toBeNull();
  localStorage.setItem("ckanban.shareDraft", draft);
  document.body.innerHTML = "";
  arrive({ text: "Shared words" });
  await wait(() => !!get(".modal.confirm"));
  expect(!!get("#new-ticket-title")).toBe(false);
  expect(get(".modal.confirm")!.textContent).toContain("Mine");
  await waitForChoice();
  press(add ? "Add to my ticket" : "Keep only mine");
  await wait(() => !!get("#new-ticket-title"));
  expect([title(), note(), said()]).toEqual(["Mine", add ? "My words\n\nShared from another app:\n> Shared words\n\n" : "My words", add]);
  expect(get(FIELD)?.textContent).toBe(add ? "east" : undefined);
  expect(posts).toEqual([]);
});

test("a form filled in by a share still says so after the next share cut it off", async () => {
  localStorage.setItem("ckanban.shareDraft", JSON.stringify({ profile: "west", title: "First share", body: "", files: "", outside: true, at: Date.now() }));
  arrive({ text: "Second share" });
  await wait(() => !!get(".modal.confirm"));
  await waitForChoice();
  press("Keep only mine");
  await wait(() => !!get("#new-ticket-title"));
  expect([title(), note(), said()]).toEqual(["First share", "", true]);
});

test("another board in the Board field takes the form there as it is now, and the second before the buttons starts again", async () => {
  arrive({ text: "Shared words", picture: true });
  await wait(() => !!get('[aria-label="Open photo 1"]') && !!get(".who-starts"));
  type(get<HTMLInputElement>("#new-ticket-title")!, "Mine");
  type(get<HTMLTextAreaElement>("#new-ticket-note")!, note() + "My words");
  press("Just do it");
  window.dispatchEvent(new Event("focus"));
  await wait(() => !start().disabled);
  const words = note();
  const away = document.hasFocus;
  // Not in front as the new form opens: only a wait that began again keeps the buttons off.
  document.hasFocus = () => false;
  try {
    await toBoard("east");
    await wait(() => boardIs("east") && !!get(".who-starts")?.textContent!.includes("kim"));
    expect([title(), note(), said()]).toEqual(["Mine", words, true]);
    expect(document.querySelectorAll('[aria-label^="Open photo"]').length).toBe(1);
    await Bun.sleep(1300);
    expect(start().disabled).toBe(true);
    press("Save for later");
    expect(made).toEqual([]);
    window.dispatchEvent(new Event("focus"));
    await wait(() => !start().disabled);
  } finally {
    document.hasFocus = away;
  }
  expect(posts).toEqual(["/api/attachments"]);
  press("Save for later");
  await wait(() => made.length === 1);
  expect(made[0][0]).toBe("/api/profiles/east/tickets");
  expect(made[0][1]).toMatchObject({ title: "Mine", mode: "auto", teammate: "c".repeat(32) });
  expect(made[0][1].body.match(/api\/attachments/g)!.length).toBe(1);
});

test("the Board field waits for a picture that uploads and a save that runs or got no answer", async () => {
  let go!: () => void;
  hold = () => new Promise<void>((yes) => { go = yes; });
  arrive({ text: "https://example.com/a", picture: true });
  await wait(() => !!get(FIELD) && posts.includes("/api/attachments"));
  const locked = () => !!get(FIELD)!.closest("fieldset[disabled]");
  expect(locked()).toBe(true);
  go();
  await wait(() => !!get('[aria-label="Open photo 1"]') && !locked());
  window.dispatchEvent(new Event("focus"));
  await wait(() => !start().disabled);
  let fail!: (e: Error) => void;
  hold = () => new Promise<void>((_, no) => { fail = no; });
  press("Save for later");
  await wait(() => made.length === 1 && locked());
  // The line dropped: the ticket may be on this board already, so it can't go to another one.
  fail(new TypeError("Failed to fetch"));
  await wait(() => get(".form-error")?.textContent!.includes("may not have been saved"));
  expect([locked(), title()]).toEqual([true, "https://example.com/a"]);
  // Changed words, and the board answers that it had made the ticket: still not to another board, or there are two.
  hold = () => undefined;
  before = true;
  type(get<HTMLTextAreaElement>("#new-ticket-note")!, note() + " more");
  press("Save for later");
  await wait(() => get(".form-error")?.textContent!.includes("already made"));
  expect(locked()).toBe(true);
});

test("a board with an unsaved ticket of its own keeps it: the form stays where it is and says so", async () => {
  const draft = (profile: string, title: string, at: number) => [profile, { profile, title, body: "", files: "", outside: false, at, form: profile, tab: null, app: true, left: true }] as const;
  localStorage.setItem("ckanban.shareDraft", JSON.stringify(Object.fromEntries([draft("east", "Older", Date.now() - 1000), draft("west", "Newer", Date.now())])));
  arrive({ text: "Shared words" });
  await wait(() => !!get(".modal.confirm"));
  await waitForChoice();
  press("Add to my ticket");
  await toBoard("east");
  await wait(() => document.body.textContent!.includes("east has an unsaved ticket"));
  expect([boardIs("West shop"), title()]).toEqual([true, "Newer"]);
  expect(JSON.parse(localStorage.getItem("ckanban.shareDraft")!).east.title).toBe("Older");
});

test("no Board field with one board, or in an ordinary New ticket", async () => {
  boards = ["west"];
  arrive({ text: "Shared words" });
  await wait(() => !!get("#new-ticket-title"));
  expect([!!get(FIELD), get(".new-ticket-modal .modal-sub")!.textContent]).toEqual([false, "West shop"]);
  root.unmount();
  document.body.innerHTML = "";
  boards = ["east", "west"];
  open("/#/east");
  await wait(() => !!get(".board"));
  document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "n", code: "KeyN", bubbles: true }));
  await wait(() => !!get("#new-ticket-title"));
  expect(!!get(FIELD)).toBe(false);
});

test("on a phone the switch leaves no dead Back step: closing the form is back on the page under it", async () => {
  const size = (width: number) => (window as unknown as { happyDOM: { setViewport(v: { width: number }): void } }).happyDOM.setViewport({ width });
  size(390);
  try {
    arrive({ text: "Shared words" });
    await wait(() => !!get(FIELD));
    const layers = () => ((history.state as { ckLayers?: string[] } | null)?.ckLayers ?? []).length;
    const before = layers();
    await toBoard("east");
    await wait(() => boardIs("east") && said());
    await Bun.sleep(100);
    expect(layers()).toBe(before);
  } finally {
    size(1280);
  }
});

test("close keeps a share until confirmed, then discards without uploading", async () => {
  chatOn = true;
  arrive({ picture: true });
  await wait(() => !!get(".share-picker"));
  expect(get<HTMLButtonElement>(".share-grid button")!.disabled).toBe(true);
  get('.share-picker [aria-label="Close"]')!.click();
  await wait(() => !!get(".confirm"));
  press("Keep choosing");
  await wait(() => !get(".confirm"));
  expect(entries.size).toBe(2);
  get('.share-picker [aria-label="Close"]')!.click();
  window.dispatchEvent(new Event("focus"));
  await wait(() => get<HTMLButtonElement>(".confirm button:last-child")?.disabled === false);
  get(".confirm button:last-child")!.click();
  await wait(() => !entries.size && !get(".share-picker"));
  expect(posts).toEqual([]);
});

test("a closed app finds a waiting share, a chat pick alone uploads, Send waits again", async () => {
  chatOn = true;
  entries.set("/share-target/" + ID, Response.json({ title: "", text: "Check\u200b this", url: "", files: [{ name: "Menu", type: "application/pdf", size: 3, kept: true }] }));
  entries.set("/share-target/" + ID + "/0", new Response("pdf"));
  open("/");
  await wait(() => !!get(".share-grid"));
  expect(posts).toEqual([]);
  expect(get(".share-picker")!.textContent).toContain("Menu.pdf");
  window.dispatchEvent(new Event("focus"));
  await wait(() => get<HTMLButtonElement>(".share-grid button")?.disabled === false);
  get(".share-grid button")!.click();
  await wait(() => !!get(".shared-for"));
  expect(get(".shared-for")!.textContent).toContain("Shared, for Pip");
  expect(get<HTMLButtonElement>(".shared-for button")!.disabled).toBe(true);
  await wait(() => !entries.size);
  const send = () => get<HTMLButtonElement>(".chatp-chat .composer .go-btn.send");
  expect(send()?.disabled).toBe(true);
  expect(send()?.getAttribute("aria-label")).toBe("Send");
  window.dispatchEvent(new Event("focus"));
  await wait(() => send()?.disabled === false);
  window.dispatchEvent(new Event("blur"));
  await wait(() => send()?.disabled === true);
  expect(posts).toEqual(["/api/attachments"]);
  expect(JSON.parse(localStorage.getItem("ckanban.draft.west.chatpage-" + pip)!).v).toContain("Shared from another app:\n> Check this");
});

test("a failed shared file stops moving until Try again and can still be removed", async () => {
  chatOn = rejectFile = true;
  entries.set("/share-target/" + ID, Response.json({ title: "", text: "Menu", url: "", files: [{ name: "Menu.pdf", type: "application/pdf", size: 3, kept: true }] }));
  entries.set("/share-target/" + ID + "/0", new Response("pdf"));
  open("/");
  window.dispatchEvent(new Event("focus"));
  await wait(() => get<HTMLButtonElement>(".share-grid button")?.disabled === false);
  get(".share-grid button")!.click();
  const retry = () => get(".shared-for button")?.textContent === "Try again";
  await wait(retry);
  expect(get(".file-card")!.textContent).toContain("Didn't upload");
  expect(get(".file-bar")).toBeNull();
  expect(get<HTMLTextAreaElement>(".composer textarea")!.value).toContain("[Menu.pdf]");
  const send = () => get<HTMLButtonElement>(".composer .go-btn.send")!;
  window.dispatchEvent(new Event("focus"));
  await wait(() => !get<HTMLButtonElement>(".shared-for button")!.disabled);
  expect(send().disabled).toBe(true);
  expect(send().querySelector(".spinner")).toBeNull();
  let finish!: () => void;
  hold = () => new Promise<void>(resolve => { finish = resolve; });
  get(".shared-for button")!.click();
  await wait(() => posts.length === 2 && !!get(".file-bar"));
  expect(send().querySelector(".spinner")).toBeTruthy();
  expect(get<HTMLTextAreaElement>(".composer textarea")!.value).toContain("[Uploading Menu.pdf…]");
  finish();
  await wait(retry);
  get('[aria-label="Remove Menu.pdf"]')!.click();
  await wait(() => !get(".file-card") && !retry());
  expect(get<HTMLTextAreaElement>(".composer textarea")!.value).toContain("> Menu");
});

test("reload after one link and before the next upload resumes only the missing file", async () => {
  chatOn = true;
  const key = "ckanban.draft.west.chatpage-" + pip;
  const first = "![image](/api/attachments/" + "d".repeat(32) + ".png)";
  const second = "![uploading image 1234…]()";
  const parts = [first, second].map((token, index) => ({ token, index, name: index + ".png" }));
  localStorage.setItem(key, JSON.stringify({ v: "Keep\n\n" + first + "\n" + second + "\nLater", marks: [{ id: ID, before: "Keep", quote: "", parts }], at: Date.now() }));
  const path = "/share-target/" + ID;
  entries.set(path, Response.json({ title: "", text: "", url: "", files: parts.map(({ name }) => ({ name, type: "image/png", size: 6, kept: true })) }));
  entries.set(path + "/picked", Response.json({ key, bot: pip, placed: true }));
  for (const part of parts) entries.set(path + "/" + part.index, new Response("pixels"));
  open("/");
  await wait(() => !!get(".shared-for") && !entries.size);
  expect(posts).toEqual(["/api/attachments"]);
  expect(JSON.parse(localStorage.getItem(key)!).v).toBe("Keep\n\n" + first + "\n![image](/api/attachments/" + "b".repeat(32) + ".png)\nLater");
  expect(document.body.textContent).toContain("Not sent");
  expect(document.body.textContent).not.toContain("Upload interrupted");
});

test("without a board only teammates appear, with no setup dialog over the picked chat", async () => {
  boards = [];
  chatOn = true;
  arrive({ text: "Buy flour" });
  await wait(() => !!get(".share-grid"));
  expect(get(".share-grid")!.textContent).not.toContain("New ticket");
  expect(document.querySelectorAll(".modal")).toHaveLength(1);
});

test("initial offline share retries both destination lists even if live events never reconnect", async () => {
  const { boardDown } = await import("../lib/boardDown");
  const online = globalThis.fetch;
  chatOn = true;
  globalThis.fetch = (async () => { throw new TypeError("offline"); }) as unknown as typeof fetch;
  try {
    arrive({ picture: true });
    await wait(() => document.body.textContent!.includes("on this phone for up to an hour"), 6500);
    expect(entries.size).toBe(2);
    globalThis.fetch = online;
    boardDown.answered();
    await wait(() => !!get(".share-grid"), 2000);
    expect(posts).toEqual([]);
  } finally {
    globalThis.fetch = online;
    boardDown.answered();
  }
}, 10000);

const { ALERT_OPENS } = await import("../lib/alertOpens");
const { settled } = await import("../lib/pageWait");

test("an alert during upload keeps the picked file and typed words for New ticket", async () => {
  hold = () => new Promise<void>(() => {});
  arrive({ text: "Caption", picture: true });
  await wait(() => !!get("#new-ticket-title") && posts.includes("/api/attachments"));
  type(get<HTMLTextAreaElement>("#new-ticket-note")!, note() + "My own words");
  await wait(() => note().includes("My own words"));
  window.dispatchEvent(new CustomEvent(ALERT_OPENS, { detail: "#/" }));
  await settled();
  expect(entries.has("/share-target/" + ID + "/picked")).toBe(true);
  expect(localStorage.getItem("ckanban.picked." + ID)).toContain("My own words");
  expect(get("#new-ticket-title")).toBeNull();
  hold = () => undefined;
  document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "n", code: "KeyN", bubbles: true }));
  await wait(() => !!get("#new-ticket-title") && !entries.size);
  expect(note()).toContain("My own words");
  expect(get('[aria-label="Open photo 1"]')).toBeTruthy();
});

const waitingBody = (text: string) => Response.json({ title: "", text, url: "", files: [] });
test("a missing teammate offers the picker again and releases the next share", async () => {
  chatOn = true;
  const gone = "e".repeat(32), two = `${Date.now() + 5}-${crypto.randomUUID()}`;
  entries.set("/share-target/" + ID, waitingBody("first"));
  entries.set("/share-target/" + ID + "/picked", Response.json({ key: "ckanban.draft.west.chatpage-" + gone, bot: gone }));
  entries.set("/share-target/" + two, waitingBody("second"));
  open("/");
  await wait(() => !!get(".share-picker") || !!get(".banner.warn"));
  expect(get(".share-picker")?.textContent).toContain("first");
  expect(get(".share-picker")?.textContent).toContain("unavailable");
  window.dispatchEvent(new Event("focus"));
  await wait(() => get<HTMLButtonElement>(".share-grid button")?.disabled === false);
  get(".share-grid button")!.click();
  await wait(() => get(".share-picker")?.textContent?.includes("second"));
});

test("dismissing the unsaved ticket question keeps the share with Chat off", async () => {
  localStorage.setItem("ckanban.shareDraft", JSON.stringify({ profile: "west", title: "Mine", body: "", files: "", outside: false, at: Date.now() }));
  arrive({ picture: true });
  await wait(() => !!get(".modal.confirm"));
  document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await wait(() => !get(".modal.confirm"));
  expect(entries.size).toBe(2);
  expect(get("#new-ticket-title")).toBeNull();
});

test("a placed share in a former home stays there and does not block the next one", async () => {
  chatOn = true;
  const key = "ckanban.draft.east.chatpage-" + pip;
  const two = `${Date.now() + 5}-${crypto.randomUUID()}`;
  const token = "![uploading image 3…]()";
  const original = JSON.stringify({ at: Date.now(), v: token, marks: [{ id: ID, before: "", quote: "", parts: [{ token, index: 0, name: "shot.png" }] }] });
  localStorage.setItem(key, original);
  entries.set("/share-target/" + ID + "/picked", Response.json({ key, bot: pip }));
  entries.set("/share-target/" + two, waitingBody("second"));
  arrive({ picture: true });
  await wait(() => get(".share-picker")?.textContent?.includes("second"));
  expect(localStorage.getItem(key)).toBe(original);
  expect(entries.has("/share-target/" + ID + "/0")).toBe(true);
  expect(posts).toEqual([]);
  expect(get(".banner.warn")?.textContent).toContain("Try again");
});

test("a pick older than an hour becomes New ticket when Chat is off", async () => {
  const id = `${Date.now() - 7200000}-${crypto.randomUUID()}`;
  entries.set("/share-target/" + id, waitingBody("Earlier"));
  entries.set("/share-target/" + id + "/picked", Response.json({ key: "ckanban.draft.west.chatpage-" + pip, bot: pip }));
  open("/");
  await wait(() => !!get("#new-ticket-title"));
  expect(note()).toContain("Earlier");
});

test("phone Back from the unsaved question returns to the picker, then a pick opens Chat", async () => {
  const { happyDOM } = window as unknown as { happyDOM: { setViewport(v: { width: number }): void } };
  happyDOM.setViewport({ width: 390 });
  try {
    chatOn = true;
    localStorage.setItem("ckanban.shareDraft", JSON.stringify({ profile: "west", title: "Mine", body: "", files: "", outside: false, at: Date.now() }));
    arrive({ text: "Menu" });
    async function pick(selector: string) {
      await wait(() => !!get(".share-grid"));
      window.dispatchEvent(new Event("focus"));
      await wait(() => get<HTMLButtonElement>(selector)?.disabled === false);
      get(selector)!.click();
    }
    await pick(".share-grid button:last-child");
    await wait(() => !!get(".modal.confirm"));
    history.back();
    await pick(".share-grid button:first-child");
    await wait(() => !entries.size);
    await settled(120);
    expect(get(".shared-for")?.textContent).toContain("Pip");
    history.back();
    await wait(() => !!get(".chatp-mates-list"));
    expect(get(".chatp-mates-list")?.textContent).toContain("Not sent");
    expect(get(".chatp-chat")).toBeNull();
    expect(localStorage.getItem("ckanban.shareDraft")).toContain("Mine");
  } finally {
    happyDOM.setViewport({ width: 1280 });
  }
});
