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
let boards: string[];
let root: ReturnType<typeof createRoot>;
/** The board runs as the installed app, not in a browser tab. */
let installed: boolean;
const media = window.matchMedia.bind(window);
window.matchMedia = ((q: string) => q === "(display-mode: standalone)" ? { matches: installed, addEventListener() {}, removeEventListener() {} } : media(q)) as typeof window.matchMedia;

beforeEach(() => {
  installed = true;
  entries = new Map();
  posts = [];
  boards = ["east", "west"];
  sessionStorage.clear();
  localStorage.clear();
  localStorage.setItem("ckanban.profile", "west");
  Object.assign(globalThis, { caches: { has: async () => true, open: async () => ({
    match: async (k: string) => entries.get(k), delete: async (k: string | { url: string }) => entries.delete(typeof k === "string" ? k : new URL(k.url).pathname), keys: async () => [...entries.keys()].map((k) => ({ url: location.origin + k })),
  }) } });
  globalThis.fetch = (async (path: string, init?: RequestInit) => {
    const url = new URL(path, location.href).pathname;
    if (init?.method === "POST") posts.push(url);
    if (url === "/api/profiles") return Response.json(boards.map((slug) => ({ slug, name: slug === "west" ? "West shop" : slug, path: "/" + slug })));
    if (url.endsWith("/teammates")) return Response.json({ default: "a".repeat(32), teammates: [
      { name: "a".repeat(32), botId: "a".repeat(32), handle: "pip", label: "Pip", runsOn: { ai: "claude" }, canWork: true, isDefault: true },
    ] });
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
const press = (label: string) => [...document.querySelectorAll("button")].find((b) => b.textContent!.includes(label))!.click();

test("a picture and a link fill in the form on the board used last, and the buttons wait a second", async () => {
  arrive({ text: "https://example.com/a", picture: true });
  await wait(() => !!get('[aria-label="Open photo 1"]'));
  expect(title()).toBe("https://example.com/a");
  expect(get("#new-ticket-shared")!.textContent).toBe("Shared from another app, check it before you start.");
  expect(get(".new-ticket-modal .modal-sub")!.textContent).toBe("West shop");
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
  expect(get(".new-ticket-modal .modal-sub")?.textContent).toBe(add ? "east" : undefined);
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
