// The user's own browser on no ticket (GET /api/board-browsers/:id/web, contracts/api.md): the Chat page's browser, Look
// around and Sign in inside the app. A real Chrome with a throwaway profile, kept by a test daemon, and a small site on
// this Mac. The Chrome window for the user is a stand-in, so none shows on the screen. Without Chrome: skipped.
import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cagedChrome } from "../fixtures/caged-chrome";
import { until, type Daemon } from "./daemon";
import { startRoomDaemon } from "./huddle-bots";
import { asUser } from "./user-browser";
import { webUser, type Heard, type WebUser } from "./web-user";

setDefaultTimeout(60_000);

const CHROME = [process.env.CHROME_PATH, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium"].find((c) => c && existsSync(c));
const SLUG = "flower-shop";
const BROWSER = "/api/board-browsers/everyday";
const TYPED = "wild-garlic-7", LOGIN = "made-up-login-value";
const LOST_MS = 3_000;
const VIEW = { w: 800, h: 600, dpr: 1, phone: false };
const at = (y: number) => `position:absolute;left:20px;top:${y}px;width:200px;height:40px;box-sizing:border-box`;
const page = (title: string, body: string) => `<!doctype html><meta charset=utf8><meta name=viewport content="width=device-width,initial-scale=1"><title>${title}</title><body style="margin:0;background:mintcream">${body}`;

let d: Daemon;
let site: ReturnType<typeof Bun.serve>;
let base = "", windows = "";
const open: WebUser[] = [];
const agents: string[] = [];
const user = (method: string, path: string, body?: unknown) => asUser(d.url, method, path, body);
const view = async () => (await user("GET", "/api/board-browsers")).data.boardBrowsers.find((b: any) => b.id === "everyday");
const getTicket = async (id: string) => (await d.api("GET", `/api/profiles/${SLUG}/tickets/${id}`)).data;
/** The Chrome windows opened for the user so far: the address of each. */
const opened = () => (existsSync(windows) ? readFileSync(windows, "utf8").split("\n").filter(Boolean) : []);

function window_(opts: Parameters<typeof webUser>[2] = {}): WebUser {
  const w = webUser(d.url, `${BROWSER}/web`, opts);
  open.push(w);
  return w;
}
const titled = (title: string) => (m: Heard) => m.t === "page" && m.title === title;
async function visit(url: string, title: string, more: any = {}): Promise<WebUser> {
  const w = window_();
  w.send({ t: "start", url: base + url, ...VIEW, ...more });
  await w.until("the page", titled(title), 20_000);
  await w.until("a picture", (m) => m.t === "picture");
  return w;
}
const tap = (w: WebUser, x: number, y: number) => { w.mark(); w.send({ t: "tap", x: x / 800, y: y / 600 }); };
const signIn = async (w: WebUser) => {
  tap(w, 60, 40);
  await w.until("the password field", (m) => m.t === "field" && m.field?.password === true);
  w.send({ t: "text", text: TYPED });
  w.send({ t: "key", key: "Enter" });
  await w.until("signed in", titled("Welcome"));
};
/** A run with the browser's tools; its secret. */
async function run(title: string): Promise<{ id: string; token: string }> {
  const id = (await d.api("POST", `/api/profiles/${SLUG}/tickets`, { title, body: "x" })).data.id as string;
  const file = d.env.FAKE_ARGS_FILE!;
  const before = existsSync(file) ? readFileSync(file, "utf8").split("\n").length - 1 : 0;
  const r = await d.api("POST", `/api/profiles/${SLUG}/tickets/${id}/chat`, { text: "Look at the shop in the browser." });
  if (r.status >= 300) throw new Error(`${r.status} ${r.text}`);
  const token = await until(async () => {
    if (!existsSync(file)) return null;
    for (const l of readFileSync(file, "utf8").split("\n").filter(Boolean).slice(before)) {
      const { args } = JSON.parse(l), i = args.indexOf("--mcp-config");
      const a: string[] | undefined = i < 0 ? undefined : JSON.parse(args[i + 1]).mcpServers?.["browser-everyday"]?.args;
      if (a?.includes("--claim")) return a[a.indexOf("--claim") + 1]!;
    }
    return null;
  }, 15_000, "the run's Claude");
  agents.push(id);
  return { id, token };
}
const claim = (token: string) => d.api("POST", `${BROWSER}/claim`, { token });
const ask = (token: string, waitMs: number) => d.api("POST", `${BROWSER}/sign-in-pause`, { token, url: `${base}/login`, waitMs });

describe.skipIf(!CHROME)("the user's own browser on no ticket", () => {
  beforeAll(async () => {
    site = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      async fetch(req) {
        const p = new URL(req.url).pathname, html = (t: string, b: string, headers = {}) => new Response(page(t, b), { headers: { "content-type": "text/html", ...headers } });
        const known = req.headers.get("cookie")?.includes(`session_id=${LOGIN}`);
        // Without an end date: Chrome drops it at its next start, unless the board keeps it.
        if (p === "/welcome" && req.method === "POST") return new Response(null, { status: 303, headers: { location: "/home", "set-cookie": `session_id=${LOGIN}; Path=/; HttpOnly` } });
        if (p === "/login") return html("Sign in", `<form method=post action=/welcome><input type=password name=p style="${at(20)}"><button style="${at(80)}">Sign in</button></form>`);
        if (p === "/home") return html(known ? "Welcome" : "Signed out", "hello");
        if (p === "/name") return html(req.headers.get("user-agent")!.includes("Android") ? "Phone page" : "Computer page", "");
        if (p === "/mail") return new Response(null, { status: 302, headers: { location: "https://accounts.google.com/v3/signin/identifier?continue=x" } });
        if (p === "/tools") return html("Tools", `<input type=file style="${at(20)}"><button style="${at(80)}" onclick="navigator.credentials.get({publicKey:{challenge:new Uint8Array(16)}}).catch((e) => document.title = e.name)">Passkey</button><a style="${at(140)}" href=/mail>Mail</a>`);
        return html("Shop", "flowers");
      },
    });
    base = `http://localhost:${site.port}`;
    const dir = mkdtempSync(join(tmpdir(), "ck-web-app-")), bin = join(dir, "google-chrome");
    windows = join(dir, "windows");
    writeFileSync(bin, `#!/bin/sh\ncase "$*" in *--remote-debugging-port*) ${cagedChrome(CHROME!)} --disable-gpu --disable-extensions "$@";; esac\nfor a in "$@"; do last="$a"; done\necho "$last" >> "${windows}"\nexec sleep 600\n`);
    chmodSync(bin, 0o755);
    d = await startRoomDaemon({ fakeMode: "slow", env: { FAKE_SLOW_MS: "3600000", CKANBAN_CHROME_BIN: bin, CKANBAN_WEB_TAB_LOST_MS: String(LOST_MS) } });
    expect(await d.api("POST", "/api/profiles", { name: "Flower shop", path: d.project })).toMatchObject({ status: 201, data: { slug: SLUG } });
    await until(async () => (await d.api("GET", "/api/board-browsers")).data.boardBrowsers.length === 1, 15_000, "the Everyday browser");
  });

  afterAll(async () => {
    if (d) await user("POST", `${BROWSER}/close`, {});
    await d?.stop();
    site?.stop(true);
  });

  afterEach(async () => {
    for (const w of open.splice(0)) await w.cut();
    for (const id of agents.splice(0)) await d.api("POST", `/api/profiles/${SLUG}/tickets/${id}/stop`, {});
    await until(async () => { const b = await view(); return !b.plainWindow && !b.windowPending && b.holders.length === 0; }, LOST_MS + 10_000, "the browser to be free");
  });

  test("only the user's own window gets in, and only the user changes where it opens", async () => {
    const refused = async (opts: Parameters<typeof webUser>[2]) => {
      const w = window_(opts);
      expect(await w.over).not.toBe("cut");
      expect(w.heard).toEqual([]);
    };
    await Promise.all([
      refused({ origin: "http://evil.example" }),
      refused({ origin: null }),
      refused({ headers: { "x-ckanban-run": `${SLUG}/t_20260101_none` } }),
      refused({ headers: { "x-ckanban-huddle-agent": "qa" } }),
      refused({ headers: { "x-ckanban-agent": "someone" } }),
      refused({ plain: true }),
    ]);
    const none = webUser(d.url, "/api/board-browsers/nope/web");
    open.push(none);
    expect(await none.over).not.toBe("cut");
    expect((await d.api("PATCH", BROWSER, { inApp: false })).status).toBe(403);
    expect((await user("PATCH", BROWSER, { inApp: "no" })).status).toBe(400);
    expect((await view()).inApp).toBe(true);
    expect((await user("PATCH", BROWSER, { inApp: false })).status).toBe(200);
    expect((await view()).inApp).toBe(false);
    expect((await user("PATCH", BROWSER, { inApp: true })).status).toBe(200);
  });

  test("a page of its own that no task sees, with the phone's page on a phone", async () => {
    const w = await visit("/name", "Computer page");
    expect(await view()).toMatchObject({ inUse: 0, holders: [], plainWindow: null });
    const phone = await visit("/name", "Phone page", { w: 390, h: 700, dpr: 3, phone: true });
    expect((await w.until("taken over", (m) => m.t === "closed")).why).toBe("ended");
    phone.send({ t: "end" });
  });

  test("a passkey and a file say to use the Chrome window", async () => {
    const w = await visit("/tools", "Tools");
    tap(w, 60, 100);
    await w.until("the page's answer", titled("NotAllowedError"));
    expect((await w.until("the note", (m) => m.t === "note")).text).toBe("Passkeys don't work here. Use Chrome window for that.");
    tap(w, 60, 40);
    expect((await w.until("the note", (m) => m.t === "note" && /file/.test(m.text))).text).toContain("Use Chrome window");
  });

  test("Google's sign-in leads to the Chrome window, and the page comes back after it", async () => {
    const w = window_();
    w.send({ t: "start", url: `${base}/mail`, ...VIEW });
    await w.until("the way to Chrome", (m) => m.t === "page" && m.needs === "google", 20_000);
    w.send({ t: "go", url: `${base}/tools` });
    await w.until("another page", (m) => m.t === "page" && m.title === "Tools" && !m.needs);
    tap(w, 60, 160);
    await w.until("the way to Chrome", (m) => m.t === "page" && m.needs === "google");
    w.mark();
    w.send({ t: "back" });
    await w.until("the page that stayed", (m) => m.t === "page" && m.title === "Tools" && !m.needs);
    tap(w, 60, 160);
    await w.until("the way to Chrome", (m) => m.t === "page" && m.needs === "google");
    const n = opened().length;
    w.send({ t: "chrome" });
    expect(await w.until("the window", (m) => m.t === "chrome", 20_000)).toMatchObject({ state: "open", back: `${base}/tools` });
    await until(async () => opened().length === n + 1, 5_000, "the window");
    expect(opened()[n]).toContain("https://accounts.google.com/v3/signin/identifier");
    expect((await view()).plainWindow).toMatchObject({ app: false });
    // Nothing opens in the app meanwhile.
    w.mark();
    w.send({ t: "start", url: `${base}/`, ...VIEW });
    await w.until("closed for now", (m) => m.t === "error" && m.code === "browser");
    await user("POST", `${BROWSER}/close`, {});
    await until(async () => !(await view()).plainWindow, 20_000, "the window to close");
    w.send({ t: "start", url: `${base}/tools`, ...VIEW });
    await w.until("the page again", titled("Tools"), 20_000);
  });

  test("a task waits for a sign-in in the app and goes on after it; the login outlives the browser", async () => {
    const a = await run("Order the tulips"), b = await run("Count the roses");
    expect((await claim(a.token)).status).toBe(200);
    expect((await claim(b.token)).status).toBe(200);
    expect((await ask(a.token, 0)).data.state).toBe("waiting");
    expect((await getTicket(a.id)).signInPause).toMatchObject({ inApp: true, window: null, windowInApp: false });

    // The other task works in the browser: it isn't cut off, the sign-in waits for it.
    const w = window_();
    w.send({ t: "start", sign: true, url: `${base}/login`, ...VIEW });
    expect((await w.until("its turn", (m) => m.t === "wait")).by.title).toBe("Count the roses");
    await d.api("POST", `/api/profiles/${SLUG}/tickets/${b.id}/stop`, {});
    await w.until("the page", titled("Sign in"), 20_000);
    expect((await getTicket(a.id)).signInPause).toMatchObject({ window: "open", windowInApp: true });
    expect((await view()).plainWindow).toMatchObject({ app: true, closing: false });
    // A Chrome window can't open beside it.
    expect((await user("POST", `${BROWSER}/sign-in`, { url: base })).status).toBe(409);
    const goesOn = ask(a.token, 30_000);
    await signIn(w);
    expect(await Promise.race([goesOn.then(() => "went on"), Bun.sleep(500).then(() => "waits")])).toBe("waits");
    w.send({ t: "end" });
    expect((await goesOn).data.state).toBe("done");
    expect((await getTicket(a.id)).signInPause).toBe(null);
    const now = await view();
    expect(now.plainWindow).toBe(null);
    expect(now.signedInByHand.map((s: any) => s.site)).toContain("localhost");

    // The browser stops and starts again.
    await d.api("POST", `/api/profiles/${SLUG}/tickets/${a.id}/stop`, {});
    await until(async () => (await view()).inUse === 0, 10_000, "the task to let go");
    expect((await user("POST", `${BROWSER}/close`, {})).data).toMatchObject({ closed: true });
    const again = await visit("/home", "Welcome");
    again.send({ t: "end" });
  });

  test("a sign-in whose app went away ends by itself, and the task goes on", async () => {
    const a = await run("Water the ferns");
    await claim(a.token);
    await ask(a.token, 0);
    const w = await visit("/login", "Sign in", { sign: true });
    const goesOn = ask(a.token, 30_000);
    await w.cut();
    expect((await goesOn).data.state).toBe("done");
  });

  test("\"I'm signed in\" on the task closes the sign-in in the app", async () => {
    const a = await run("Prune the hedge");
    await claim(a.token);
    await ask(a.token, 0);
    const w = await visit("/login", "Sign in", { sign: true });
    expect((await user("POST", `${BROWSER}/sign-in-pause/done`, { slug: SLUG, ticket: a.id })).status).toBe(200);
    expect((await w.until("the end", (m) => m.t === "closed")).why).toBe("done");
    expect((await ask(a.token, 10_000)).data.state).toBe("done");
  });

  test("Chrome window from a sign-in: the task goes on waiting, for that window", async () => {
    const a = await run("Repot the fig");
    await claim(a.token);
    await ask(a.token, 0);
    const w = await visit("/login", "Sign in", { sign: true });
    w.send({ t: "chrome" });
    expect(await w.until("the window", (m) => m.t === "chrome", 20_000)).toMatchObject({ state: "open" });
    expect((await getTicket(a.id)).signInPause).toMatchObject({ window: "open", windowInApp: false });
    await user("POST", `${BROWSER}/close`, {});
    expect((await ask(a.token, 30_000)).data.state).toBe("done");
  });

  test("the board restarts during a sign-in: the browser is held for the app, then goes on", async () => {
    // From a browser that stands still, and before anything is typed.
    await user("POST", `${BROWSER}/close`, {});
    const w = await visit("/login", "Sign in", { sign: true });
    d.kill("SIGKILL");
    await w.over;
    await d.respawn();
    await until(async () => (await d.api("GET", "/api/board-browsers")).data.boardBrowsers[0]?.plainWindow?.app === true, 15_000, "the browser to be held");
    // The app is back before its time is over: the same sign-in goes on.
    const back = await visit("/login", "Sign in", { sign: true });
    await signIn(back);
    await Bun.sleep(LOST_MS + 1_000);
    expect((await view()).plainWindow).toMatchObject({ app: true });
    back.send({ t: "end" });
    await until(async () => !(await view()).plainWindow, 10_000, "the sign-in to end");
  });

  test("the pages opened here are found again by a part of their address or name, without sign-ins", async () => {
    const find = async (q: string) => (await user("POST", "/api/board-browsers/history", { q })).data.pages;
    const w = await visit("/name?token=made-up-token", "Computer page");
    const [page] = await until(async () => { const r = await find("comp"); return r.length ? r : null; }, 15_000, "the page in the history");
    expect(page).toMatchObject({ browser: "everyday", browserName: "Everyday", title: "Computer page", own: true, site: false });
    expect(page.url).toMatch(/\/name(\?|$)/);
    expect(page.url).not.toContain("made-up-token");
    expect((await find("localhost"))[0].site).toBe(true);
    // Earlier tests stood on /login many times.
    expect((await find("")).map((p: any) => new URL(p.url).pathname)).not.toContain("/login");
    expect(await find("sign in")).toEqual([]);
    w.send({ t: "end" });

    const path = "/api/board-browsers/history", body = JSON.stringify({ q: "comp" });
    const refused = async (headers: Record<string, string>) => (await fetch(d.url + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body })).status;
    expect(await Promise.all([
      refused({}), refused({ origin: "http://evil.example" }), refused({ origin: d.url, "x-ckanban-run": `${SLUG}/t_20260101_none` }),
      refused({ origin: d.url, "x-ckanban-huddle-agent": "qa" }), refused({ origin: d.url, "x-ckanban-agent": "someone" }), refused({ origin: d.url }),
    ])).toEqual([403, 403, 403, 403, 403, 403]);
  });

  test("what the user typed, and the login, are in none of the board's files", () => {
    const files = (readdirSync(d.home, { recursive: true }) as string[]).filter((f) => !/^browsers\/everyday\/(?!ckanban)/.test(f) && statSync(join(d.home, f), { throwIfNoEntry: false })?.isFile());
    expect(files.length).toBeGreaterThan(5);
    for (const words of [TYPED, LOGIN]) {
      expect(files.filter((f) => readFileSync(join(d.home, f)).includes(words))).toEqual([]);
      expect(d.log()).not.toContain(words);
    }
  });
});
