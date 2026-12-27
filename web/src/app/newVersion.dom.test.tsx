// The open page loads a new version by itself: only when the board serves another file (or another version name), once
// per file, and never while something could be lost.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { until } from "../lib/pageWait";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
const original = globalThis.fetch;
afterAll(() => { globalThis.fetch = original; return GlobalRegistrator.unregister(); });
/** The live connection: the page's own code, on a stand-in source. */
const sources: { onopen?: () => void; onerror?: (e: unknown) => void; readyState: number }[] = [];
Object.assign(globalThis, { EventSource: class { readyState = 1; constructor() { sources.push(this as never); } close() {} } });
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { App } = await import("./App");
const { askedUpdate, notQuiet, onTouch, pageScript, RETRY_MS, STILL_MS, usedLately } = await import("./newVersion");
const { underway } = await import("../lib/api");

const page = (file: string) => `<!doctype html><html><head><script type="module" crossorigin src="/assets/${file}.js"></script></head><body></body></html>`;
let served: string | null;
let version: string;
/** So many requests for the version name get no answer. */
let nameless = 0;
let asked: number;
/** So many reads of the page get no answer. */
let away = 0;
let loads: number;
/** The days Dreaming asked for. */
const days: string[] = [];
globalThis.fetch = (async (url: string) => {
  const path = new URL(url, location.href).pathname;
  if (path === "/") {
    asked++;
    if (served === null || away-- > 0) throw new TypeError("Failed to fetch");
    return new Response(served, { headers: { "content-type": "text/html" } });
  }
  if (path === "/api/version" && nameless > 0) { nameless--; throw new TypeError("Failed to fetch"); }
  if (path === "/api/version") return Response.json({ version, install: { state: "idle" } });
  if (path === "/api/profiles") return Response.json(["east", "west"].map((slug) => ({ slug, name: slug.toUpperCase(), path: `/${slug}` })));
  if (path.endsWith("/tickets")) return Response.json({ tickets: [], doneTotal: 0 });
  if (path.startsWith("/api/dreaming/days/")) days.push(path.split("/").pop()!);
  return new Promise(() => {});
}) as unknown as typeof fetch;
location.reload = () => { loads++; };

let root: ReturnType<typeof createRoot> | undefined;

const realNow = Date.now;
beforeEach(() => { served = page("index-OLD"); version = "dev"; asked = loads = away = 0; askedUpdate(false); });
afterEach(() => {
  root?.unmount();
  root = undefined;
  document.body.innerHTML = document.head.innerHTML = "";
  localStorage.clear();
  sessionStorage.clear();
});
async function open(shows = ".board") {
  history.replaceState(null, "", "#/east");
  if (!document.head.querySelector("script")) document.head.append(Object.assign(document.createElement("script"), { type: "x" }));
  document.head.querySelector("script")!.setAttribute("src", "/assets/index-OLD.js");
  root = createRoot(document.body.appendChild(document.createElement("div")));
  root.render(createElement(App));
  await until(() => document.querySelector(shows));
}
const back = () => { const s = sources.at(-1)!; s.onerror?.({}); s.onopen?.(); };
/** The board restarted, and the page asked what it serves now. */
async function restart(file: string | null, name = "dev") {
  served = file === null ? null : page(file);
  version = name;
  const before = asked;
  back();
  await until(() => asked > before);
  await Bun.sleep(20);
}
const look = async () => { document.dispatchEvent(new Event("visibilitychange")); await Bun.sleep(30); };
const add = (html: string) => { const d = document.createElement("div"); d.innerHTML = html; document.body.append(d); return d; };

test("the same version name with another file: an idle page loads it", async () => {
  await open();
  await restart("index-NEW");
  expect(loads).toBe(1);
});

test("the same file, an answer that isn't the page, or no answer: nothing", async () => {
  await open();
  await restart("index-OLD");
  served = "<title>Sign in</title>";
  back();
  await Bun.sleep(30);
  await restart(null);
  expect(loads).toBe(0);
});

test("a read that gets no answer is tried again, a few times over about a minute", async () => {
  const minute = RETRY_MS.reduce((a, b) => a + b, 0);
  expect(minute).toBeGreaterThan(45_000);
  expect(minute).toBeLessThan(75_000);
  const real = RETRY_MS.splice(0, 99, 40, 40, 40);
  try {
    await open();
    // Counted in reads, not in time: the look and its first two tries get no answer, the last try does.
    served = page("index-NEW");
    away = RETRY_MS.length;
    const first = asked;
    back();
    await until(() => loads === 1);
    // The look, its three tries, and the read right before the load.
    expect(asked - first).toBe(1 + RETRY_MS.length + 1);
    // Then it stops.
    const before = asked;
    await restart(null);
    await until(() => asked - before >= 1 + RETRY_MS.length);
    await Bun.sleep(200);
    expect(asked - before).toBe(1 + RETRY_MS.length);
    // A page it can't read is an answer: nothing to load, no more tries.
    served = "<title>Sign in</title>";
    const then = asked;
    back();
    await until(() => asked > then);
    await Bun.sleep(200);
    expect(asked - then).toBe(1);
    expect(loads).toBe(1);
  } finally {
    RETRY_MS.splice(0, 99, ...real);
  }
});

test("a new version that waits isn't forgotten when the next read gets no answer", async () => {
  await open();
  const form = add("<form></form>");
  await restart("index-NEW");
  await restart(null);
  form.remove();
  served = page("index-NEW");
  await look();
  expect(loads).toBe(1);
});

test("no answer about the version name: the file is compared all the same", async () => {
  await open();
  nameless = 1;
  await restart("index-NEW");
  expect(loads).toBe(1);
});

test("typed words wait; once they are gone the page loads", async () => {
  await open();
  const box = add("<textarea></textarea>").querySelector("textarea")!;
  box.value = "half a sent";
  await restart("index-NEW");
  await look();
  expect(loads).toBe(0);
  box.value = "";
  await look();
  expect(loads).toBe(1);
});

test("words typed while the board is asked a last time are kept", async () => {
  await open();
  const box = add("<input>").querySelector("input")!;
  const busy = add("<form></form>");
  await restart("index-NEW");
  busy.remove();
  document.dispatchEvent(new Event("visibilitychange"));
  box.value = "h";
  await Bun.sleep(30);
  expect(loads).toBe(0);
});

test("each file is loaded once, so an answer that never matches can't loop", async () => {
  await open();
  await restart("index-NEW");
  await restart("index-NEW");
  expect(loads).toBe(1);
  await restart("index-NEWER");
  expect(loads).toBe(2);
});

test("a browser that keeps nothing never loads by itself: it could loop", async () => {
  await open();
  const { sessionStorage: real } = globalThis;
  Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: { getItem: () => null, setItem: () => { throw Error("full"); }, removeItem() {} } });
  try {
    await restart("index-NEW");
    expect(loads).toBe(0);
  } finally {
    Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: real });
  }
});

test("another version name waits for a quiet moment too, but at once after Update now", async () => {
  await open();
  await Bun.sleep(20);
  add("<textarea></textarea>").querySelector("textarea")!.value = "mine";
  await restart("index-OLD", "0.24.0");
  await look();
  expect(loads).toBe(0);
  askedUpdate(true);
  version = "0.25.0";
  back();
  await until(() => loads === 1);
});

test("a board that is away at the quiet moment: later", async () => {
  await open();
  const form = add("<form></form>");
  await restart("index-NEW");
  served = null;
  form.remove();
  await look();
  expect(loads).toBe(0);
  served = page("index-NEW");
  await look();
  expect(loads).toBe(1);
});

test("a change on its way to the board waits", async () => {
  await open();
  let done = () => {};
  void underway(new Promise<void>((r) => { done = r; }));
  await restart("index-NEW");
  expect(loads).toBe(0);
  done();
  await Bun.sleep(0);
  await look();
  expect(loads).toBe(1);
});

test("the open page and the board's filters come back", async () => {
  const place = { board: "east", routine: null, team: { action: "show", view: "teammates" }, filters: ["running"], tags: [] };
  sessionStorage.setItem("ckanban.pageAfterLoad", JSON.stringify({ ...place, tab: "memory" }));
  await open(".team-page");
  expect(document.querySelector(".team-page")!.getAttribute("aria-label")).toBe("Memory");
  // Once: a later reload by the user opens the board as before.
  expect(sessionStorage.getItem("ckanban.pageAfterLoad")).toBeNull();
  root!.unmount();
  document.body.innerHTML = "";
  // Another board's place says nothing here.
  sessionStorage.setItem("ckanban.pageAfterLoad", JSON.stringify({ ...place, board: "west", tab: "memory" }));
  await open();
  expect(document.querySelector(".team-page")).toBeNull();
});

test("Dreaming comes back on the day it showed", async () => {
  const place = { board: "east", tab: "dreaming", dream: "2026-12-24", routine: null, team: { action: "show", view: "teammates" }, filters: [], tags: [] };
  sessionStorage.setItem("ckanban.pageAfterLoad", JSON.stringify(place));
  await open(".team-page .drm");
  expect(document.querySelector(".team-page")!.getAttribute("aria-label")).toBe("Dreaming");
  await until(() => days.length);
  expect(days).toEqual(["2026-12-24"]);
});

test("what isn't quiet", () => {
  const now = realNow() + 10 * STILL_MS;
  const at = (html: string) => { const d = add(html); const why = notQuiet(now); d.remove(); return why; };
  expect(at("<textarea></textarea><input><input type=checkbox checked><input type=range value=3>")).toBeNull();
  // The open ticket's title is a field of its own: only a changed one is words.
  expect(at("<textarea data-saved='Bags'>Bags</textarea>")).toBeNull();
  expect(at("<textarea data-saved='Bags'>Bags and</textarea>")).toBe("words in a field");
  expect(at("<aside class=side-panels hidden></aside>")).toBeNull();
  expect(at('<div class=drawer-wrap><aside class=panel role=dialog></aside></div>')).toBeNull();
  for (const html of ["<input value=a>", "<textarea>a</textarea>", "<div hidden><input type=search value=a></div>", "<div contenteditable>a</div>", "<input type=password value=a>"]) {
    expect([html, at(html)]).toEqual([html, "words in a field"]);
  }
  for (const html of ["<div role=dialog></div>", "<div class=overlay></div>", "<aside class=side-panels></aside>", "<form></form>", "<div class=qfoot></div>",
    "<div class=panel-huddle-start></div>", "<button class=toast-action></button>", '<div class="file-viewer beside"></div>', '<div class=drawer-wrap><aside class=panel role=dialog><div role=dialog></div></aside></div>']) {
    expect([html, at(html)]).toEqual([html, "a window or form is open"]);
  }
});

test("a message about a tap that was lost waits to be read; other errors don't hold the page", async () => {
  const { Toaster, toast, dismissToast } = await import("../components/toast");
  const { tapFailed } = await import("../components/tapFailed");
  const { boardDown } = await import("../lib/boardDown");
  expect(boardDown.state()).toBe("up");
  const host = document.body.appendChild(document.createElement("div"));
  const at = createRoot(host);
  const why = () => notQuiet(realNow() + 10 * STILL_MS);
  await act(async () => at.render(createElement(Toaster)));
  await act(async () => { toast("Couldn't load more", { tone: "error" }); });
  expect(host.querySelectorAll(".toast")).toHaveLength(1);
  expect(why()).toBeNull();
  await act(async () => { tapFailed(new Error("no"), "mark", "Oven", " done"); });
  expect(why()).toBe("a window or form is open");
  await act(async () => { host.querySelectorAll<HTMLElement>(".toast").forEach((t) => dismissToast(Number(t.dataset.id))); });
  await act(() => new Promise<void>((r) => setTimeout(r, 200)));
  expect(why()).toBeNull();
  await act(async () => at.unmount());
  host.remove();
});

test("keys, the mouse and a held pointer count for a while", () => {
  window.dispatchEvent(new Event("keydown"));
  expect(notQuiet()).toBe("in use");
  expect(notQuiet(realNow() + STILL_MS + 10)).toBeNull();
  window.dispatchEvent(new Event("pointerdown"));
  expect(notQuiet(realNow() + STILL_MS + 10)).toBe("in use");
  window.dispatchEvent(new Event("pointerup"));
  expect(notQuiet(realNow() + STILL_MS + 10)).toBeNull();
});

test("the window counts as used for a while after a touch; a pointer event without a move isn't one", () => {
  const move = (x: number) => window.dispatchEvent(new PointerEvent("pointermove", { clientX: x, clientY: 5 }));
  move(1);
  const now = Date.now;
  let told = 0;
  const off = onTouch(() => { told++; });
  try {
    expect(usedLately(60_000)).toBe(true);
    Date.now = () => now() + 61_000;
    expect(usedLately(60_000)).toBe(false);
    // The page moved under a mouse that lies still: the browser tells of a pointer, nobody touched it.
    move(1);
    expect([usedLately(60_000), told, notQuiet(Date.now())]).toEqual([false, 0, null]);
    move(2);
    expect([usedLately(60_000), told]).toEqual([true, 1]);
    // Coming back to the window counts too, but holds no new version back.
    Date.now = () => now() + 130_000;
    window.dispatchEvent(new Event("focus"));
    expect([usedLately(60_000), told, notQuiet(Date.now())]).toEqual([true, 2, null]);
  } finally { off(); Date.now = now; }
});

test("the page's script is read from the board's page only", () => {
  expect(pageScript(page("index-a_B-9"))).toBe("assets/index-a_B-9.js");
  expect(pageScript('<script type="module" src="/src/app/main.tsx"></script>')).toBeNull();
  expect(pageScript('<link href="/assets/index-a.css">')).toBeNull();
});
