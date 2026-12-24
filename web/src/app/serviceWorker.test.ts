// How the page opens from the copy the browser kept: the real service worker (public/sw.js) on a stand-in cache store.
import { beforeEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ORIGIN = "http://board.test";
const SOURCE = readFileSync(join(import.meta.dir, "../../public/sw.js"), "utf8");
const JS = "text/javascript;charset=utf-8";
const HTML = "text/html;charset=utf-8";

/** Keys come in the order they were stored. Like Safari's, storing a key again leaves it at its old place. */
function cacheStore() {
  const all = new Map<string, Map<string, Response>>();
  const urlOf = (k: string | { url: string }) => new URL(typeof k === "string" ? k : k.url, ORIGIN).href;
  const opened = (m: Map<string, Response>) => ({
    put: async (k: string | { url: string }, v: Response) => void m.set(urlOf(k), v),
    addAll: async (ks: string[]) => { for (const k of ks) m.set(urlOf(k), new Response("first", { headers: { "content-type": HTML } })); },
    match: async (k: string | { url: string }) => m.get(urlOf(k))?.clone(),
    delete: async (k: string | { url: string }) => m.delete(urlOf(k)),
    keys: async () => [...m.keys()].map((url) => ({ url })),
  });
  return {
    all,
    caches: {
      open: async (n: string) => opened(all.get(n) ?? all.set(n, new Map()).get(n)!),
      has: async (n: string) => all.has(n), keys: async () => [...all.keys()], delete: async (n: string) => all.delete(n),
    },
  };
}

let store = cacheStore();
let on: Record<string, (e: any) => void> = {};
/** What the board serves now, and every path the worker asked it for. "/" is the page. */
let board: Record<string, [body: string, type: string, status?: number]> = {};
let asked: string[] = [];
let online = true;

beforeEach(() => {
  store = cacheStore();
  on = {};
  board = {};
  asked = [];
  online = true;
  new Function("self", "caches", "location", "fetch", SOURCE)(
    { addEventListener: (n: string, f: any) => { on[n] = f; }, clients: { claim() {} }, skipWaiting() {} },
    store.caches, { origin: ORIGIN },
    async (r: { url: string }) => {
      const path = new URL(r.url).pathname;
      asked.push(path);
      if (!online) throw new TypeError("offline");
      const [body, type, status = 200] = board[path] ?? ["gone", "text/plain", 404];
      return new Response(body, { status, headers: { "content-type": type } });
    });
});

/** Runs one event to its end, with everything the worker still does after answering. */
async function run(name: string, event: object = {}): Promise<Response | null> {
  const work: Promise<unknown>[] = [];
  let answer: Promise<Response> | null = null;
  on[name]({ ...event, waitUntil: (p: Promise<unknown>) => { work.push(p); }, respondWith: (r: Promise<Response>) => { answer = r; } });
  const res = await answer;
  for (let i = 0; i < work.length; i++) await work[i];
  await new Promise((r) => setTimeout(r, 0));
  return res;
}
const get = async (path: string, mode = "cors") =>
  (await run("fetch", { request: { method: "GET", mode, url: ORIGIN + path, headers: new Headers() } }))!;
const open = async () => (await get("/", "navigate")).text();
const stored = () => [...store.all.values()].flatMap((m) => [...m.keys()]).map((u) => new URL(u).pathname);

test("a stored file of the page is used without asking the board", async () => {
  board["/assets/index-a.js"] = ["program", JS];
  expect(await (await get("/assets/index-a.js")).text()).toBe("program");
  expect(asked).toEqual(["/assets/index-a.js"]);
  expect(await (await get("/assets/index-a.js")).text()).toBe("program");
  expect(asked).toEqual(["/assets/index-a.js"]);
});

test("the page itself is asked for every time, so a new build shows on the next opening", async () => {
  board = { "/": ["old page", HTML], "/assets/index-a.js": ["old program", JS] };
  expect(await open()).toBe("old page");
  await get("/assets/index-a.js");
  board = { "/": ["new page", HTML], "/assets/index-b.js": ["new program", JS] };
  expect(await open()).toBe("new page");
  expect(await (await get("/assets/index-b.js")).text()).toBe("new program");
  // A page still open on the old build keeps its own files.
  expect(await (await get("/assets/index-a.js")).text()).toBe("old program");
  online = false;
  expect(await open()).toBe("new page");
});

test("a web page or an error sent in place of a file is never stored", async () => {
  board["/assets/index-a.js"] = ["<html>", HTML];
  await get("/assets/index-a.js");
  board["/assets/index-a.js"] = ["gone", "text/plain", 404];
  expect((await get("/assets/index-a.js")).status).toBe(404);
  expect(stored()).toEqual([]);
  board["/assets/index-a.js"] = ["program", JS];
  expect(await (await get("/assets/index-a.js")).text()).toBe("program");
});

test("copies kept by the worker before this one are dropped", async () => {
  await (await store.caches.open("ckanban-shell-v3")).put("/assets/index-a.js", new Response("<html>", { headers: { "content-type": HTML } }));
  await run("install");
  await run("activate");
  expect([...store.all.keys()]).toHaveLength(1);
  expect(stored()).not.toContain("/assets/index-a.js");
});

test("at most 40 stored; the page and a file in use are not the ones thrown out", async () => {
  board["/"] = ["page", HTML];
  await run("install");
  board["/assets/index-a.js"] = ["program", JS];
  await get("/assets/index-a.js");
  for (let i = 0; i < 100; i++) {
    board[`/assets/part-${i}.js`] = [`part ${i}`, JS];
    await get(`/assets/part-${i}.js`);
    if (i % 10 === 0) await get("/assets/index-a.js"); // every opening uses it
  }
  expect(stored().length).toBe(40);
  expect(asked.filter((p) => p === "/assets/index-a.js")).toHaveLength(1);
  expect(stored()).toContain("/assets/part-99.js");
  expect(stored()).not.toContain("/assets/part-0.js");
  online = false;
  expect((await get("/", "navigate")).ok).toBe(true);
});
