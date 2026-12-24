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
const media = window.matchMedia.bind(window);
window.matchMedia = ((q: string) => q === "(display-mode: standalone)" ? { matches: installed, addEventListener() {}, removeEventListener() {} } : media(q)) as typeof window.matchMedia;

beforeEach(() => {
  installed = true;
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
    match: async (k: string) => entries.get(k), delete: async (k: string | { url: string }) => entries.delete(typeof k === "string" ? k : new URL(k.url).pathname), keys: async () => [...entries.keys()].map((k) => ({ url: location.origin + k })),
  }) } });
  globalThis.fetch = (async (path: string, init?: RequestInit) => {
    const url = new URL(path, location.href).pathname;
    if (init?.method === "POST") {
      posts.push(url);
      if (url.endsWith("/tickets")) made.push([url, JSON.parse(String(init.body))]);
      await hold(url);
      if (before && url.endsWith("/tickets")) return Response.json({ id: "t_1", status: "backlog", title: "Mine", sentBefore: true, tags: [], order: 1 });
    }
    if (url === "/api/profiles") return Response.json(boards.map((slug) => ({ slug, name: slug === "west" ? "West shop" : slug, path: "/" + slug })));
    if (url.endsWith("/teammates")) {
      const mate = (c: string, handle: string, isDefault: boolean) => ({ name: c.repeat(32), botId: c.repeat(32), handle, label: handle, runsOn: { ai: "claude" }, canWork: true, isDefault });
      const west = url.includes("/west/");
      return Response.json({ default: (west ? "a" : "c").repeat(32), teammates: [mate("a", "pip", west), mate("c", "kim", !west)] });
    }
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
  arrive({ title: "Do step X", text: "https://example.com/a", picture: true });
  await wait(() => document.body.textContent!.includes("Share works from the installed app"));
  await wait(() => !!get(".board") && !entries.size);
  await Bun.sleep(300);
  expect(!!get("#new-ticket-title")).toBe(false);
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

test("without a board it waits behind the first screen", async () => {
  boards = [];
  arrive({ text: "Buy flour" });
  await wait(() => !!get(".modal"));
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
