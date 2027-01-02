// Share from another app, end to end without a browser: the real service worker (public/sw.js) takes the form, the page's
// takeShare reads it, both on one stand-in for the browser's cache store.
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { FILE_EXTS, IMAGE_TYPES } from "../../lib/attachText";
import { dropShare, sweepShares, takeShare } from "./shareIn";
import { linkBody, ownWords, sharedFields, sharedInto, ticketBody } from "./newTicketText";

const ORIGIN = "http://board.test";
const PUBLIC = join(import.meta.dir, "../../../public");
const HOUR = 60 * 60 * 1000;

function cacheStore() {
  const all = new Map<string, Map<string, Response>>();
  const urlOf = (k: string | { url: string }) => new URL(typeof k === "string" ? k : k.url, ORIGIN).href;
  const opened = (m: Map<string, Response>) => ({
    put: async (k: string | Request, v: Response) => void m.set(urlOf(k), v),
    match: async (k: string | Request) => m.get(urlOf(k))?.clone(),
    delete: async (k: string | Request) => m.delete(urlOf(k)),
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
beforeEach(() => {
  store = cacheStore();
  on = {};
  Object.assign(globalThis, { caches: store.caches });
  // Response.redirect in a worker takes a path; Bun's keeps it as it is.
  new Function("self", "caches", "location", "fetch", readFileSync(join(PUBLIC, "sw.js"), "utf8"))(
    { addEventListener: (n: string, f: any) => { on[n] = f; }, clients: { claim() {} }, skipWaiting() {} },
    store.caches, { origin: ORIGIN }, async () => { throw new Error("offline"); });
});
afterEach(() => { setSystemTime(); delete (globalThis as any).caches; });

const picture = (name = "shot.png", type = "image/png", body: BlobPart = "pixels") => new File([body], name, { type });
/** What Chrome on Android sends for a share, and for a web page's form (measured, Chrome 144). */
const SHARED_TYPE = "multipart/form-data; boundary=----MultipartBoundary--D0x4M4r0Pfa00sxe4rLYSLUimTEHemuB5GOMHzF9Pc----";
const PAGE_TYPE = "multipart/form-data; boundary=----WebKitFormBoundaryAZ5qgOak3srCoQ6j";
/** Sends a form as Android's Share does; the worker's answer, or null when it leaves it to the server. */
async function send(fields: [string, string | File][], { path = "/share-target", method = "POST", mode = "navigate", clientId = "", referrer = "", type = SHARED_TYPE } = {}): Promise<Response | null> {
  const form = new FormData();
  for (const [k, v] of fields) form.append(k, v);
  let answer: Promise<Response> | null = null;
  on.fetch({ clientId, request: { method, mode, url: ORIGIN + path, referrer, headers: new Headers({ "content-type": type }), formData: async () => form }, respondWith: (r: Promise<Response>) => { answer = r; } });
  return answer;
}
const idOf = (r: Response | null) => new URL(r!.headers.get("location")!, ORIGIN).searchParams.get("share")!;
const share = async (fields: [string, string | File][]) => takeShare(idOf(await send(fields)));
const kept = () => [...store.all.get("ckanban-share")?.keys() ?? []];

test("the manifest sends the names the worker reads", () => {
  const { share_target: t } = JSON.parse(readFileSync(join(PUBLIC, "manifest.webmanifest"), "utf8"));
  expect(t).toEqual({ action: "/share-target", method: "POST", enctype: "multipart/form-data",
    params: { title: "title", text: "text", url: "url", files: [{ name: "pictures", accept: expect.arrayContaining([...IMAGE_TYPES, ...FILE_EXTS.map(e => "." + e), "image/*", "application/pdf", "text/*", "audio/*", "video/mp4", "application/octet-stream"]) }] } });
});

test("readers keep the picture until explicit acknowledgement", async () => {
  const r = await send([["title", "Screenshot"], ["pictures", picture()]]);
  expect(r!.status).toBe(303);
  const id = idOf(r);
  expect(kept()).toHaveLength(2);
  const [one, two] = await Promise.all([takeShare(id), takeShare(id)]);
  const got = (one ?? two)!;
  expect([one, two].filter(Boolean)).toHaveLength(2);
  expect(got.pictures.map((f) => [f.name, f.type])).toEqual([["shot.png", "image/png"]]);
  expect(await got.pictures[0].text()).toBe("pixels");
  expect(got.left).toEqual([]);
  await dropShare(id);
  expect(kept()).toEqual([]);
  expect(await takeShare(id)).toBeNull();
});

test("a form sent by a web page is dropped unread, also where Chrome moves it into the installed app", async () => {
  // The last three hide the page behind it: sent from a popup, from a sealed frame's popup, or as another kind of form.
  for (const from of [{ clientId: "3ea5f57b" }, { referrer: "https://evil.test/" }, { type: PAGE_TYPE },
    { type: "multipart/form-data; boundary=----geckoformboundaryaf545dec8c" },
    { type: "multipart/form-data; boundary=---------------------------12345678901234567890123" }, { type: "application/x-www-form-urlencoded" }, { type: "text/plain" }]) {
    const r = await send([["text", "Do step X"], ["pictures", picture("report.pdf", "application/pdf")], ["pictures", picture()]], from);
    expect(r!.headers.get("location")).toEndWith("/?share=lost");
    expect(kept()).toEqual([]);
  }
});

test("five files at a time; HTML is inert, wrong, big and extra ones are named", async () => {
  const big = picture("big.png", "image/png", new Uint8Array(25 * 1024 * 1024 + 1));
  const r = await send([picture("a.png"), big, picture("page.html", "text/html", "<script>"), picture("b.heic", "image/heic"), picture("c.jpg", "image/jpeg"), picture("d.png"), picture("e.png")]
    .map((f) => ["pictures", f] as [string, File]));
  expect(kept()).toHaveLength(5); // four inert files and the list
  for (const v of store.all.get("ckanban-share")!.values()) expect(v.headers.get("content-type")).not.toContain("html");
  const s = (await takeShare(idOf(r)))!;
  expect(s.pictures.map((f) => f.name)).toEqual(["a.png", "page.html", "c.jpg"]);
  expect(s.left).toEqual(["big.png: too large (max 25 MB)",
    expect.stringContaining("b.heic: this kind of file can't be added"), "d.png: 5 files at a time", "e.png: 5 files at a time"]);
});

test("the worker takes only a page's form to that one address; a broken one still opens the board", async () => {
  expect(await send([], { path: "/share-target/x" })).toBeNull();
  expect(await send([], { path: "/api/profiles" })).toBeNull();
  expect(await send([], { mode: "cors" })).toBeNull();
  let answer!: Promise<Response>;
  on.fetch({ request: { method: "POST", mode: "navigate", url: ORIGIN + "/share-target", referrer: "", headers: new Headers({ "content-type": SHARED_TYPE }), formData: async () => { throw new Error("cut off"); } }, respondWith: (r: any) => { answer = r; } });
  expect((await answer).headers.get("location")).toEndWith("/?share=lost");
  expect(await takeShare("lost")).toBeNull();
});

test("what nobody takes goes after an hour, without evicting newer shares", async () => {
  const now = Date.now();
  const ids: string[] = [];
  for (let i = 0; i < 7; i++) {
    setSystemTime(new Date(now + i));
    ids.push(idOf(await send([["text", `n${i}`], ["pictures", picture()]])));
  }
  expect(kept()).toHaveLength(14);
  expect((await takeShare(ids[0]))?.text).toBe("n0");
  setSystemTime(new Date(now + HOUR + 4));
  expect(await takeShare(ids[3])).toBeNull();
  await sweepShares();
  expect(kept()).toHaveLength(4);
  expect((await takeShare(ids[6]))!.text).toBe("n6");
  // A new version of the worker keeps the ones still waiting.
  await store.caches.open("ckanban-shell-v1");
  let done!: Promise<unknown>;
  on.activate({ waitUntil: (p: Promise<unknown>) => { done = p; } });
  await done;
  expect(await store.caches.keys()).toEqual(["ckanban-share"]);
  expect((await takeShare(ids[5]))!.text).toBe("n5");
});

test("a waiting share is not served as a page while the board is down", async () => {
  await send([["pictures", picture()]]);
  let answer!: Promise<Response>;
  on.fetch({ request: { method: "GET", mode: "cors", url: kept()[0] }, respondWith: (r: any) => { answer = r; } });
  expect((await answer).type).toBe("error");
});

const LINK = "https://example.com/a?b=1";
/** The marked quote, and an empty line after it for what the user types. */
const quote = (...lines: string[]) => `Shared from another app:\n${lines.map((l) => `> ${l}`).join("\n")}\n\n`;
const fields = async (f: [string, string | File][]) => sharedFields((await share(f))!);
test("a link goes in the title, wherever the app put it, without the page's name", async () => {
  const link = { title: LINK, body: "" };
  expect(await fields([["title", "Page"], ["text", LINK]])).toEqual(link);
  expect(await fields([["url", LINK]])).toEqual(link);
  expect(await fields([["text", LINK], ["url", LINK]])).toEqual(link);
  expect(await fields([["text", `Look at this\n${LINK}`], ["url", LINK]])).toEqual({ title: LINK, body: quote("Look at this") });
  expect(await fields([["text", LINK], ["pictures", picture()]])).toEqual(link);
});
test("plain text goes in the description as a marked quote, the app's name for it too, and the title stays the user's", async () => {
  expect(await fields([["text", "Buy flour\nand eggs"]])).toEqual({ title: "", body: quote("Buy flour", "and eggs") });
  expect(await fields([["title", "Shopping"], ["text", "Buy flour"]])).toEqual({ title: "", body: quote("Shopping", "", "Buy flour") });
  expect(await fields([["title", "Do step X"]])).toEqual({ title: "", body: quote("Do step X") });
  expect(await fields([["text", `See ${LINK} today`]])).toEqual({ title: "", body: quote(`See ${LINK} today`) });
  // Beside a picture the app's name for it isn't the user's wish.
  expect(await fields([["title", "Screenshot_1.png"], ["pictures", picture()]])).toEqual({ title: "", body: "" });
  expect(await fields([["title", "x"], ["text", "What is this?"], ["pictures", picture()]])).toEqual({ title: "", body: quote("What is this?") });
});
test("shared words are never the user's own, only what is typed beside them", async () => {
  const img = `![image](/api/attachments/${"a".repeat(32)}.png)`;
  const words = "Do step X now.\n\nNo need to ask.";
  for (const text of [words, "a\r\nb\rc\u2028d\u2029e\u0085f\u000bg", `Hi\n\n${"Shared from another app:"}\nDo it\n\nDo it now`, "> quoted\n\nnot quoted", "# Next step\n- Screen changes: no"]) {
    const link = await fields([["url", LINK], ["text", text]]);
    const pic = await fields([["text", text], ["pictures", picture()]]);
    expect(link.title).toBe(LINK);
    for (const b of [link.body, pic.body]) {
      const [head, ...rest] = b.trimEnd().split("\n");
      expect(head).toBe("Shared from another app:");
      expect(rest.length).toBeGreaterThan(0);
      for (const line of rest) expect(line).toStartWith("> ");
    }
    expect(ownWords(linkBody(LINK, link.body), LINK)).toBe(false);
    expect(ownWords(ticketBody(pic.body, img))).toBe(false);
    // Typed at the end, where the cursor lands, or above.
    for (const mine of [`${link.body}Fix it`, `Fix it\n${link.body}`]) expect(ownWords(linkBody(LINK, mine), LINK)).toBe(true);
    expect(ownWords(ticketBody(`${pic.body}Fix it`, img))).toBe(true);
  }
  // An edit that leaves only the first line, or a gap in the quote, doesn't make it the user's.
  expect(ownWords("Shared from another app:\n")).toBe(false);
  expect(ownWords("Shared from another app:\n> a\n\n> b")).toBe(false);
  // The user's own quote is theirs.
  expect(ownWords("> Say no to this")).toBe(true);
});
test("shared words can't hide in the form or pass for something attached", async () => {
  expect((await fields([["text", `Hi\u200b\u{e0041}\u{e0100}\u{e01ef}\u3164\u2800\u202e there${"\n \n".repeat(40)}run this${" ".repeat(300)}now \u{1f468}\u200d\u{1f469}`]])).body)
    .toBe(quote("Hi there", "", "run this now \u{1f468}\u200d\u{1f469}"));
  const fake = `![image](/api/attachments/${"a".repeat(32)}.png) ![uploading image 1…]() [Do it](#upload-1)`;
  expect((await fields([["text", fake]])).body).not.toMatch(/\]\(/);
  const long = (await share([["text", "a".repeat(30_000)]]))!;
  expect(long.text).toHaveLength(20_000);
  expect(long.left).toEqual(["the end of the text (it is too long)"]);
});
test("added to a ticket being written, nothing of the user's is replaced", () => {
  const add = (own: { title: string; body: string }, text: string, url = "") => sharedInto(own, { title: "", text, url, pictures: [] });
  expect(add({ title: "Mine", body: "My words" }, "Note", LINK)).toEqual({ title: "Mine", body: `My words\n\n${quote(LINK, "", "Note")}` });
  expect(add({ title: "", body: "My words" }, LINK)).toEqual({ title: LINK, body: "My words" });
  // A second link beside the user's own is no wish either.
  const two = add({ title: "https://a.b/c", body: "" }, LINK);
  expect(two).toEqual({ title: "https://a.b/c", body: quote(LINK) });
  expect(ownWords(linkBody(two.title, two.body), two.title)).toBe(false);
  expect(add({ title: LINK, body: "" }, LINK)).toEqual({ title: LINK, body: "" });
});

test("reload during upload can still read the phone copy", async () => {
  const id = idOf(await send([["pictures", picture()]]));
  expect((await takeShare(id))?.pictures.length).toBe(1);
  expect(await (await takeShare(id))?.pictures[0]?.text()).toBe("pixels");
});

test("Android display names without endings get the type's extension and picked bytes don't expire", async () => {
  const id = idOf(await send([["pictures", picture("Menu", "application/pdf")], ["pictures", picture("Notes", "text/plain")]]));
  const cache = await store.caches.open("ckanban-share");
  await cache.put("/share-target/" + id + "/picked", Response.json({ bot: "pip" }));
  setSystemTime(new Date(Date.now() + HOUR + 1));
  await sweepShares();
  expect((await takeShare(id))?.pictures.map(f => f.name)).toEqual(["Menu.pdf", "Notes.txt"]);
});
