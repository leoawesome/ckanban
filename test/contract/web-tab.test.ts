// The user's own browser on a ticket (GET .../web-pages and .../web, contracts/api.md): a real Chrome with a throwaway
// profile, kept by a test daemon, and small pages served from this Mac. Without Chrome the tests are skipped.
import { cagedChrome } from "../fixtures/caged-chrome";
import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { until, type Daemon } from "./daemon";
import { startAgentDaemon as startDaemon } from "./huddle-bots";
import { PHONE_HOST, phoneHeaders, writeRemoteJson } from "./phone";
import { asUser } from "./user-browser";
import { webUser, type Heard, type WebUser } from "./web-user";

setDefaultTimeout(60_000);

const CHROME = [process.env.CHROME_PATH, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium"].find((c) => c && existsSync(c));
const SLUG = "browser-trial";
const RUN = "x-ckanban-run";
const SECRET = "correct horse battery";
const LOST_MS = 4_000, IDLE_MS = 20_000;

/** Tells whether something calls `Runtime.enable` on the page: only then are the errors a page prints looked into. */
const NOTICES = `window.noticed = false; Error.prepareStackTrace = () => { window.noticed = true; return ""; };
setInterval(() => { console.debug(new Error()); document.title = "noticed: " + window.noticed; }, 100);`;
const at = (x: number, y: number, w = 200, h = 40) => `position:absolute;left:${x}px;top:${y}px;width:${w}px;height:${h}px;box-sizing:border-box`;
const page = (title: string, body: string, script = "") => `<!doctype html><meta charset=utf8><meta name=viewport content="width=device-width,initial-scale=1,minimum-scale=1"><title>${title}</title><body style="margin:0;height:4000px;background:linear-gradient(white,steelblue)">${body}<script>${script}</script>`;
const PAGES: Record<string, string> = {
  "/": page("Home", `
    <button id=b style="${at(20, 20)}" onclick="document.title='clicked'">Click me</button>
    <a href="/second" style="${at(20, 80)}">Second page</a>
    <label style="${at(20, 140, 100)}" for=t>Your name</label><input id=t style="${at(120, 140)}" onkeydown="window.keys=(window.keys||0)+1" oninput="document.title='typed '+value.length">
    <label style="${at(20, 200, 100)}" for=p>Secret</label><input id=p type=password style="${at(120, 200)}">
    <select id=s aria-label="Colour" style="${at(20, 260)}" onchange="document.title='chose '+value"><option value=r>Red<option value=g>Green<option value=x disabled>Grey<option value=b>Blue</select>
    <input id=d type=date aria-label="Day" style="${at(240, 260)}" onchange="document.title='day '+value">
    <textarea id=a placeholder="Notes" style="${at(20, 320, 300, 60)}"></textarea>
    <div style="${at(400, 20, 300, 60)};background:gold" onclick="document.title='yellow'">Yellow box</div>`),
  "/second": page("Second", `<p style="${at(20, 20)}">The second page</p>`),
  "/ask": page("Ask", `<button style="${at(20, 20)}" onclick="document.title='answer '+confirm('Delete it?')">Ask</button>
    <button style="${at(20, 80)}" onclick="document.title='said '+prompt('Your name?','Ann')">Prompt</button>
    <button style="${at(20, 140)}" onclick="document.title='armed';window.addEventListener('beforeunload',e=>e.preventDefault())">Arm</button>`),
  "/windows": page("Windows", `<a target=_blank href="/second" style="${at(20, 20)}">New window</a>
    <button style="${at(20, 80)}" onclick="window.open('file:///etc/passwd')">Bad window</button>
    <a href="file:///etc/passwd" style="${at(20, 140)}">Bad link</a>
    <a href="mailto:a@example.com" style="${at(20, 200)}">Mail</a>
    <a href="/redirect-file" style="${at(20, 260)}">Bad redirect</a>
    <input type=file style="${at(20, 320)}">
    <a href="/file" style="${at(20, 380)}">Download</a>
    <button style="${at(20, 440)}" onclick="location=window.URL.createObjectURL(new Blob(['<h1>made up</h1>'],{type:'text/html'}))">Blob</button>
    <a href="/locked" style="${at(20, 500)}">Locked</a>`),
  "/notices": page("Notices", `<input id=n style="${at(20, 20)}">`, NOTICES),
  "/places": page("Places", "", `addEventListener("pointerdown", (e) => { document.title = "at " + Math.round(e.clientX) + "," + Math.round(e.clientY); }, true);
    addEventListener("resize", () => { document.title = "size " + innerWidth + "x" + innerHeight; });`),
  // A scrollbar that takes room, on every Mac: Chrome's own only does where a mouse is connected.
  "/bar": page("Bar", `<style>::-webkit-scrollbar { width: 15px; background: red; }</style><button style="${at(200, 20)}">Buy</button>
    <iframe style="${at(100, 100, 400, 200)};border:0" src="http://localhost:PORT/places"></iframe>`, `addEventListener("pointerdown", (e) => { document.title = "at " + Math.round(e.clientX) + "," + Math.round(e.clientY); }, true);`),
  "/frame": page("Frame", `<iframe style="${at(100, 100, 400, 200)};border:0" src="http://localhost:PORT/inside"></iframe>`),
  "/inside": page("Inside", `<input aria-label="Inside" style="${at(20, 20)}">`),
  // Passwords the page itself shows as dots, and ones it shows in plain letters before the cursor is ever in them.
  "/secrets": page("Secrets", `<textarea aria-label="Dots" style="${at(20, 20)};-webkit-text-security:disc">${SECRET}</textarea>
    <iframe style="${at(20, 80, 500, 60)};border:0" srcdoc='<body style="margin:0"><input id=i aria-label="In a frame" type=password value="${SECRET}" style="${at(0, 0)}"><button style="${at(220, 0, 100)}" value=text onclick="i.type=this.value">Show</button>'></iframe>
    <div id=host style="${at(20, 160, 500, 60)}"></div>`, `const r = host.attachShadow({ mode: "open" });
    r.innerHTML = '<input aria-label="In a shadow" type=password value="${SECRET}" style="${at(0, 0)}"><button style="${at(220, 0, 100)}">Show</button>';
    r.querySelector("button").onclick = () => { r.querySelector("input").type = "text"; };`),
  "/alerts": page("Alerts", "", `setTimeout(() => { for (;;) alert("again"); }, 300)`),
  // Hangs once it is on its way to a slow page: Chrome passes nothing on to it from then on.
  "/leaving": page("Leaving", "", `setTimeout(() => { location.href = "/slow"; setTimeout(() => { for (;;); }, 1000); }, 300)`),
  "/busy": page("Busy", "", `setTimeout(() => { document.title = "stuck"; setTimeout(() => { for (;;); }, 1500); }, 300)`),
  "/mail": page("Mail", `<a href="mailto:a@example.com" style="${at(20, 20)}">Mail</a><button style="${at(20, 80)}" onclick="location='mailto:b@example.com'">Script</button><a target=_blank href="mailto:c@example.com" style="${at(20, 140)}">New window</a><button style="${at(20, 200)}" onclick="document.body.append(Object.assign(document.createElement('iframe'),{src:'mailto:d@example.com'}));document.title='framed'">Frame</button>`),
  "/mail-early": page("Early", `<button style="${at(20, 20)}" onclick="location='mailto:f@example.com'">Mail</button><img src=/silent>`),
  "/mail-loop": page("Loop", "", `location = "mailto:e@example.com"`),
  // A helper of the page's own, one that this helper starts, and one of a frame of another site.
  "/workers": page("Workers", `<iframe src="http://localhost:PORT/worker-frame"></iframe>`, `const said = new Set(), tell = (x) => { said.add(x); document.title = "work: " + [...said].sort(); };
    const code = (c) => URL.createObjectURL(new Blob([c], { type: "text/javascript" }));
    addEventListener("message", (e) => tell(e.data));
    new Worker(code("postMessage('page'); new Worker(URL.createObjectURL(new Blob([\\"postMessage('nested')\\"]))).onmessage = (e) => postMessage(e.data);")).onmessage = (e) => tell(e.data);`),
  "/worker-frame": page("Worker frame", "", `new Worker(URL.createObjectURL(new Blob(["postMessage('frame')"]))).onmessage = (e) => parent.postMessage(e.data, "*");`),
  "/flood": page("Flood", "", `setInterval(() => { window.open("/second"); window.open(""); window.open("mailto:a@example.com"); window.open("file:///etc/passwd"); }, 100)`),
};

let d: Daemon;
let site: ReturnType<typeof Bun.serve>;
let base = "";
/** The pages asked for, in order. */
const asked: string[] = [];
const open: WebUser[] = [];
/** A file with more switches for the next start of Chrome. */
let chromeMore = "";

const user = (method: string, path: string, body?: unknown) => asUser(d.url, method, path, body);
const ticket = async (title: string) => {
  const r = await d.api("POST", `/api/profiles/${SLUG}/tickets`, { title, body: "x" });
  if (r.status !== 201) throw new Error(`no ticket: ${r.status} ${r.text}`);
  return r.data.id as string;
};
const path = (id: string) => `/api/profiles/${SLUG}/tickets/${id}/web`;
const chromePort = () => readFileSync(join(d.home, "browsers", "everyday", "DevToolsActivePort"), "utf8").split("\n")[0]!;
/** One call to the board browser, or to a tab in it, over a connection of the test's own. */
async function browserCall(method: string, params: any = {}, tab?: string): Promise<any> {
  const at = tab ? `/devtools/page/${tab}` : new URL((await (await fetch(`http://127.0.0.1:${chromePort()}/json/version`)).json() as any).webSocketDebuggerUrl).pathname;
  const ws = new WebSocket(`ws://127.0.0.1:${chromePort()}${at}`);
  await new Promise((r) => (ws.onopen = r));
  ws.send(JSON.stringify({ id: 1, method, params }));
  const r = await new Promise<any>((done) => (ws.onmessage = (e) => { const m = JSON.parse(String(e.data)); if (m.id === 1) done(m.result); }));
  ws.close();
  return r;
}
/** The hidden tabs the board holds (Chrome keeps empty ones of its own, with nobody attached to them). */
const hidden = async () => !existsSync(join(d.home, "browsers", "everyday", "DevToolsActivePort")) ? [] : ((await browserCall("Target.getTargets", { filter: [{}] })).targetInfos as any[]).filter((t) => t.type === "other" && t.attached);
const VIEW = { w: 800, h: 600, dpr: 1, phone: false };

function window_(id: string, opts: Parameters<typeof webUser>[2] = {}): WebUser {
  const w = webUser(d.url, path(id), opts);
  open.push(w);
  return w;
}
const titled = (title: string) => (m: Heard) => m.t === "page" && m.title === title;
const error = (code: string) => (m: Heard) => m.t === "error" && m.code === code;
/** Opens a page and waits until it is there and seen. */
async function visit(id: string, url: string, title: string, view: any = VIEW, ms?: number): Promise<WebUser> {
  const w = window_(id);
  w.send({ t: "start", url: base + url, ...view });
  await w.until("the page", titled(title), ms);
  await w.until("a picture", (m) => m.t === "picture");
  return w;
}
/** A tap at a place in the page's own pixels. */
const tap = (w: WebUser, x: number, y: number, more: any = {}) => { w.mark(); w.send({ t: "tap", x: x / 800, y: y / 600, ...more }); };
const end = async (w: WebUser) => { w.send({ t: "end" }); await until(async () => (await hidden()).length === 0, 10_000, "the tab to close"); await w.cut(); };

describe.skipIf(!CHROME)("the user's own browser on a ticket", () => {
  beforeAll(async () => {
    site = Bun.serve({
      hostname: "127.0.0.1", port: 0, idleTimeout: 60,
      fetch(req) {
        const p = new URL(req.url).pathname;
        asked.push(p);
        if (p === "/redirect-file") return new Response(null, { status: 302, headers: { location: "file:///etc/passwd" } });
        if (p === "/redirect-app") return new Response(null, { status: 302, headers: { location: "someapp://open" } });
        if (p === "/redirect") return new Response(null, { status: 302, headers: { location: "/second" } });
        if (p === "/file") return new Response("x".repeat(1000), { headers: { "content-type": "application/octet-stream", "content-disposition": "attachment; filename=ck-web-tab-test.bin" } });
        if (p === "/locked") return new Response("no", { status: 401, headers: { "www-authenticate": "Basic realm=x" } });
        if (p === "/slow") return Bun.sleep(6_000).then(() => new Response(PAGES["/"], { headers: { "content-type": "text/html" } }));
        if (p === "/silent") return new Promise<Response>(() => {});
        const html = PAGES[p];
        return html ? new Response(html.replace("PORT", String(site.port)), { headers: { "content-type": "text/html" } }) : new Response("no", { status: 404 });
      },
    });
    base = `http://127.0.0.1:${site.port}`;
    // A script in Chrome's place: the board would otherwise make a copy of the whole app for this data folder.
    const bin = join(mkdtempSync(join(tmpdir(), "ck-web-chrome-")), "google-chrome");
    writeFileSync(bin, `#!/bin/sh\n${cagedChrome(CHROME!)} --disable-gpu --disable-extensions $(cat "${chromeMore = join(bin, "..", "more")}" 2>/dev/null) "$@"\n`);
    chmodSync(bin, 0o755);
    d = await startDaemon({
      env: { CKANBAN_CHROME_BIN: bin, CKANBAN_WEB_TAB_LOST_MS: String(LOST_MS), CKANBAN_WEB_TAB_IDLE_MS: String(IDLE_MS) },
    });
    expect((await d.api("POST", "/api/profiles", { name: "Browser trial", path: d.project }))).toMatchObject({ status: 201, data: { slug: SLUG } });
    await until(async () => (await d.api("GET", "/api/board-browsers")).data.boardBrowsers.length === 1, 15_000, "the Everyday browser");
  });

  afterAll(async () => {
    if (d) await user("POST", "/api/board-browsers/everyday/close", {});
    await d?.stop();
    site?.stop(true);
  });

  // A test that failed halfway leaves nothing open for the next one.
  afterEach(async () => {
    for (const w of open.splice(0)) await w.cut();
    await until(async () => (await hidden()).length === 0, LOST_MS + 5_000, "every tab to close");
  });

  test("the pages of a ticket: those saved from its last run, cleaned, and the browser they open in", async () => {
    const id = await ticket("Pages");
    const list = `/api/profiles/${SLUG}/tickets/${id}/web-pages`;
    expect((await user("GET", list)).data).toEqual({ state: "ready", browser: { id: "everyday", name: "Everyday" }, pages: [] });
    const dir = join(d.home, "profiles", SLUG, "tickets", id, "browser-pages");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "everyday.json"), JSON.stringify({ at: Date.now(), urls: ["http://localhost:5173/a", "https://example.com/x?token=1", "http://localhost:5173/a", "file:///etc/passwd"] }));
    expect((await user("GET", list)).data.pages).toEqual([
      { url: "http://localhost:5173/a", name: "localhost:5173/a", browser: "everyday", live: false },
      { url: "https://example.com/x", name: "example.com/x", browser: "everyday", live: false },
    ]);
    expect((await user("GET", `/api/profiles/${SLUG}/tickets/t_20260101_none/web-pages`)).status).toBe(404);
    // Not for a program on this Mac, nor for a run.
    expect((await d.api("GET", list)).status).toBe(403);
    expect((await asUser(d.url, "GET", list, undefined, { headers: { [RUN]: `${SLUG}/${id}` } })).status).toBe(403);
  });

  test("only the user's own window gets in", async () => {
    const id = await ticket("Callers");
    const refused = async (opts: Parameters<typeof webUser>[2]) => {
      const w = window_(id, opts);
      expect(await w.over).not.toBe("cut");
      expect(w.heard).toEqual([]);
    };
    await Promise.all([
      refused({ origin: "http://evil.example" }),
      refused({ origin: null }),
      refused({ headers: { [RUN]: `${SLUG}/${id}` } }),
      refused({ headers: { "x-ckanban-huddle-agent": "qa" } }),
      refused({ headers: { "x-ckanban-agent": "someone" } }),
      // A program that isn't a browser, with the right Origin.
      refused({ plain: true }),
    ]);
    // The board browser itself: a page in it asks with its own Chrome, which the board started.
    const w = await visit(id, "/second", "Second");
    const tab = await browserCall("Target.createTarget", { url: d.url });
    await until(async () => (await browserCall("Runtime.evaluate", { expression: "location.origin", returnByValue: true }, tab.targetId)).result.value === d.url, 10_000, "the board's page");
    const js = `new Promise(r => { const ws = new WebSocket(${JSON.stringify(d.url.replace("http", "ws") + path(id))}); ws.onopen = () => r("open"); ws.onclose = () => r("refused"); })`;
    expect((await browserCall("Runtime.evaluate", { expression: js, awaitPromise: true, returnByValue: true }, tab.targetId)).result.value).toBe("refused");
    await browserCall("Target.closeTarget", { targetId: tab.targetId });
    await end(w);
  });

  test("the user's phone gets in through phone access; this Mac under the same name, and other pages, don't", async () => {
    const id = await ticket("Phone");
    writeRemoteJson(d.home, true);
    const at = `http://127.0.0.1:${d.remotePort}`, origin = `https://${PHONE_HOST}`;
    const { origin: _, ...headers } = phoneHeaders("POST");
    // The test's own process stands in for Tailscale (daemon.ts), so no browser's name is needed.
    const from = (o: string | null, more: Record<string, string> = {}) => { const w = webUser(at, path(id), { plain: true, origin: o, headers: { ...headers, ...more } }); open.push(w); return w; };
    for (const w of [from("https://evil.example"), from(null), from(origin, { "x-forwarded-for": "127.0.0.1" }), from(origin, { "tailscale-user-login": "stranger@example.com" }), from(origin, { [RUN]: `${SLUG}/${id}` })]) {
      expect(await w.over).not.toBe("cut");
      expect(w.heard).toEqual([]);
    }
    const w = from(origin);
    w.send({ t: "start", url: `${base}/second`, w: 390, h: 700, dpr: 3, phone: true });
    await w.until("the page", titled("Second"));
    await w.until("a picture", (m) => m.t === "picture");
    // It ends with what let it in: the connection goes, and with it the way to the tab.
    const shell = () => { const s = webUser(at, `/api/profiles/${SLUG}/shell?cols=80&rows=24`, { plain: true, origin, headers }); open.push(s); return s; };
    const ended = async (what: string, w: WebUser) => expect([what, await Promise.race([w.over, Bun.sleep(10_000).then(() => "still open")])]).toEqual([what, expect.stringMatching(/^closed/)]);
    const events = await fetch(`${at}/api/events`, { headers: phoneHeaders("GET") });
    expect(events.status).toBe(200);
    const stream = events.text().then(() => "ended", () => "ended");
    const terminal = shell();
    await until(async () => terminal.heard.length > 0, 10_000, "the terminal");
    writeRemoteJson(d.home, false);
    await Promise.all([ended("the browser, switched off", w), ended("the terminal, switched off", terminal), stream]);
    const again = async () => {
      writeRemoteJson(d.home, true);
      const w = from(origin);
      w.send({ t: "start", url: `${base}/second`, w: 390, h: 700, dpr: 3, phone: true });
      await w.until("the page", titled("Second"));
      return w;
    };
    const w2 = await again();
    // Nothing changed: it stays, longer than the board takes to look.
    await Bun.sleep(3_000);
    w2.mark();
    w2.send({ t: "go", url: `${base}/` });
    await w2.until("still open", titled("Home"));
    writeRemoteJson(d.home, true, { allowedLogin: "someone@example.com" });
    await ended("another login", w2);
    const w3 = await again();
    writeRemoteJson(d.home, true, { host: "other.tail0000.ts.net" });
    await ended("another host", w3);
    writeRemoteJson(d.home, false);
  });

  test("a field that shows dots, or did, is a password field wherever it is", async () => {
    const id = await ticket("Dots");
    const w = await visit(id, "/secrets", "Secrets");
    const got: unknown[] = [];
    for (const [label, y, show] of [["Dots", 40, false], ["In a frame", 100, true], ["In a shadow", 180, true]] as const) {
      if (show) { tap(w, 280, y); await Bun.sleep(400); }
      tap(w, 100, y);
      const { field } = await w.until(label, (m) => m.t === "field" && m.field?.label === label);
      got.push([label, field.password, field.value]);
    }
    expect(got).toEqual([["Dots", true, ""], ["In a frame", true, ""], ["In a shadow", true, ""]]);
    expect(JSON.stringify(w.heard.map((m) => ({ ...m, jpeg: undefined })))).not.toContain(SECRET);
    await end(w);
  });

  for (const [at, title, what] of [["/alerts", "Alerts", "asks without end"], ["/busy", "stuck", "hangs"]] as const) {
    test(`a page that ${what} is left for another page of the same site`, async () => {
      const w = window_(await ticket(`Leave ${at}`));
      w.send({ t: "start", url: base + at, ...VIEW });
      await w.until(at, at === "/alerts" ? (m) => m.t === "question" : titled(title));
      await Bun.sleep(2_000);
      w.mark();
      w.send({ t: "go", url: `${base}/second` });
      await w.until(`the page after ${at}`, titled("Second"), 12_000);
      await w.until("its picture", (m) => m.t === "picture");
      await until(async () => (await hidden()).length === 1, 5_000, "the old tab to close");
      expect((await hidden())[0].url).toBe(`${base}/second`);
      w.mark();
      w.send({ t: "go", url: `${base}/` });
      await w.until("and on from there", titled("Home"));
      tap(w, 60, 40);
      await w.until("a click there", titled("clicked"));
      await end(w);
    });
  }

  // Chrome often gives the next page of a site to the process of the last one. A script without end keeps that process
  // busy after its tab closed, and the next page never came. Here every page of the site shares one process, always.
  describe("with one process for the whole site", () => {
    const restart = async (more: string) => {
      await user("POST", "/api/board-browsers/everyday/close", {});
      const portFile = join(d.home, "browsers", "everyday", "DevToolsActivePort");
      await until(async () => !existsSync(portFile) || !(await fetch(`http://127.0.0.1:${chromePort()}/json/version`).catch(() => null)), 15_000, "Chrome to quit");
      writeFileSync(chromeMore, more);
    };
    beforeAll(async () => {
      await restart("--process-per-site");
      // Chrome starts here: on a busy Mac that alone takes up to 10 seconds, and it isn't what is tested.
      await end(await visit(await ticket("Chrome starts"), "/", "Home", VIEW, 30_000));
    });
    afterAll(() => restart(""));

    for (const [at, title] of [["/alerts", "Alerts"], ["/busy", "stuck"]] as const) {
      test(`${at} is left, closed and opened again, and the agent's tab beside it goes on`, async () => {
        const id = await ticket(`One process ${at}`);
        await end(await visit(id, "/second", "Second"));
        // The agent's tab, in the same process.
        const agent = (await browserCall("Target.createTarget", { url: `${base}/notices` })).targetId;
        const agentSees = async () => (await Promise.race([browserCall("Runtime.evaluate", { expression: "location.pathname", returnByValue: true }, agent), Bun.sleep(1_000)]))?.result?.value;
        await until(async () => (await agentSees()) === "/notices", 10_000, "the agent's page");
        const stuck = async () => {
          const w = await visit(id, "/second", "Second");
          w.send({ t: "go", url: base + at });
          await w.until(at, at === "/alerts" ? (m) => m.t === "question" : titled(title));
          await until(async () => (await agentSees()) === undefined, 5_000, "the shared process to be stuck");
          w.mark();
          return w;
        };
        const w = await stuck();
        w.send({ t: "go", url: `${base}/second` });
        await w.until(`the page after ${at}`, titled("Second"), 12_000);
        await w.until("its picture", (m) => m.t === "picture");
        // A script that just runs is stopped, and its tab knows the way back. One that asks without end needs a new tab.
        if (at === "/busy") await w.until("a way back", (m) => m.t === "page" && m.back === true);
        expect(await agentSees()).toBe("/notices");
        await end(w);
        const again = await stuck();
        again.send({ t: "reload" });
        await again.until("it loaded again", at === "/alerts" ? (m) => m.t === "page" && m.title === "" : titled("Busy"), 12_000);
        await end(again);
        const back = await stuck();
        back.send({ t: "back" });
        await back.until("the page before it", titled("Second"), 12_000);
        await end(back);
        await end(await stuck());
        await end(await visit(id, "/second", "Second"));
        expect(await agentSees()).toBe("/notices");
        await browserCall("Target.closeTarget", { targetId: agent });
      });
    }

    test("a page whose process can't be freed gets words that say so", async () => {
      const id = await ticket("One process, leaving");
      await end(await visit(id, "/second", "Second"));
      const agent = (await browserCall("Target.createTarget", { url: `${base}/notices` })).targetId;
      const from = asked.length;
      const w = window_(id);
      w.send({ t: "start", url: `${base}/leaving`, ...VIEW });
      await until(async () => asked.slice(from).includes("/slow"), 10_000, "the slow page to be asked for");
      await Bun.sleep(7_000);
      w.mark();
      w.send({ t: "go", url: `${base}/second` });
      const m = await w.until("words", (m) => m.t === "error", 16_000);
      expect(m).toMatchObject({ code: "failed", url: `${base}/second`, text: expect.stringContaining("still busy with the page before this one") });
      await end(w);
      // What the words say to do works.
      await browserCall("Target.closeTarget", { targetId: agent });
      await restart("--process-per-site");
      await end(await visit(id, "/second", "Second"));
    });
  });

  test("a page that hangs on its way to another one is left in a new tab", async () => {
    const from = asked.length;
    const w = window_(await ticket("Leaving"));
    w.send({ t: "start", url: `${base}/leaving`, ...VIEW });
    await until(async () => asked.slice(from).includes("/slow"), 10_000, "the slow page to be asked for");
    await Bun.sleep(7_000);
    w.mark();
    w.send({ t: "go", url: `${base}/second` });
    await w.until("the page after it", titled("Second"), 20_000);
    await end(w);
  });

  test("a slow server's page isn't taken for one that hangs", async () => {
    const w = await visit(await ticket("Slow"), "/second", "Second");
    const from = asked.length;
    w.mark();
    w.send({ t: "go", url: `${base}/slow` });
    await w.until("the slow page", titled("Home"), 12_000);
    expect(asked.slice(from).filter((p) => p === "/slow")).toHaveLength(1);
    await w.until("a way back", (m) => m.t === "page" && m.back === true);
    await end(w);
  });

  test("a page can't open Mail or another app, however it tries, and it stays there", async () => {
    // One that does ends Chrome here (fixtures/caged-chrome.ts), and every wait below fails.
    const w = await visit(await ticket("Mail links"), "/mail", "Mail", VIEW, 20_000);
    for (const y of [40, 100, 40]) {
      tap(w, 60, y);
      await w.until("the note", (m) => m.t === "note" && /opens an app/.test(m.text));
      await Bun.sleep(700);
      await w.until("the page again", titled("Mail"));
      await until(async () => (await hidden())[0]?.url === `${base}/mail`, 5_000, "the way back");
    }
    tap(w, 60, 160);
    await w.until("the note", (m) => m.t === "note" && /opens an app/.test(m.text));
    tap(w, 60, 220);
    await w.until("the frame", titled("framed"));
    await Bun.sleep(700);
    // Pressed before the page finished loading: Chrome then puts the next page in its place.
    w.mark();
    w.send({ t: "go", url: `${base}/mail-early` });
    await w.until("a page that loads for ever", titled("Early"));
    tap(w, 60, 40);
    await w.until("the note", (m) => m.t === "note" && /opens an app/.test(m.text));
    await Bun.sleep(1_000);
    await until(async () => (await hidden())[0]?.url === `${base}/mail-early`, 5_000, "the way back");
    // A page that goes there each time it opens is left alone.
    w.mark();
    w.send({ t: "go", url: `${base}/mail-loop` });
    await w.until("the note", (m) => m.t === "note" && /opens an app/.test(m.text));
    await Bun.sleep(1_500);
    w.send({ t: "go", url: `${base}/second` });
    await w.until("another page", titled("Second"));
    await end(w);
  });

  test("a page can't flood the window with notes", async () => {
    const w = await visit(await ticket("Flood"), "/flood", "Flood");
    w.mark();
    const from = w.heard.length;
    await Bun.sleep(4_000);
    const said = w.heard.slice(from).filter((m) => m.t === "note" || m.t === "error");
    expect(said.length).toBeGreaterThan(0);
    expect(said.length).toBeLessThanOrEqual(5);
    await end(w);
  });

  test("open, click, type, choose, scroll and back, in a tab of its own", async () => {
    const id = await ticket("Everything");
    // The first start brings Chrome up.
    const w = await visit(id, "/", "Home");
    expect(w.heard.find((m) => m.t === "started")).toMatchObject({ browser: { id: "everyday", name: "Everyday" } });
    expect(w.heard.findLast((m) => m.t === "page")).toMatchObject({ url: base + "/", share: base + "/", local: true, back: false, signedIn: false });
    const pic = w.heard.find((m) => m.t === "picture")!;
    expect([pic.w, pic.h, pic.sharp, pic.jpeg.subarray(0, 3).toString("hex")]).toEqual([800, 600, false, "ffd8ff"]);

    // The agent's tab next to it, which nothing below may touch.
    const agent = (await browserCall("Target.createTarget", { url: `${base}/notices` })).targetId;
    const agentSees = async () => (await browserCall("Runtime.evaluate", { expression: "JSON.stringify([location.pathname, document.activeElement.id, document.querySelector('input').value, scrollY, innerWidth, document.hidden])", returnByValue: true }, agent)).result.value;
    await until(async () => (await agentSees())?.includes("notices"), 10_000, "the agent's page");
    const before = await agentSees();

    tap(w, 60, 40);
    await w.until("the click", titled("clicked"));
    tap(w, 500, 50);
    await w.until("the box's click", titled("yellow"));

    // Typing: letters as keys, a pasted piece at once.
    tap(w, 200, 160);
    expect((await w.until("the field", (m) => m.t === "field" && m.field)).field).toMatchObject({ kind: "text", label: "Your name", value: "", password: false, multiline: false });
    tap(w, 200, 160);
    await w.until("the same field again", (m) => m.t === "field" && m.field?.label === "Your name");
    for (const c of "Ann") w.send({ t: "text", text: c });
    w.send({ t: "text", text: " Müller 你好" });
    await w.until("the value", (m) => m.t === "field" && m.field?.value === "Ann Müller 你好");
    await w.until("the page's own title for it", titled("typed 13"));
    w.send({ t: "key", key: "Backspace" });
    await w.until("one less", (m) => m.t === "field" && m.field?.value === "Ann Müller 你");
    w.send({ t: "key", key: "a", meta: true });
    w.send({ t: "text", text: "B" });
    await w.until("select all, then a letter", (m) => m.t === "field" && m.field?.value === "B");
    w.send({ t: "fill", text: "From the phone" });
    await w.until("the phone's text", (m) => m.t === "field" && m.field?.value === "From the phone");

    // A password's value stays in the page.
    tap(w, 200, 220);
    await w.until("the password field", (m) => m.t === "field" && m.field?.password);
    w.send({ t: "text", text: SECRET });
    await Bun.sleep(700);
    expect(w.heard.findLast((m) => m.t === "field")!.field).toMatchObject({ kind: "password", label: "Secret", value: "", password: true });

    // A list: its options come over, and it is chosen without Chrome's own menu.
    tap(w, 100, 280);
    expect((await w.until("the list", (m) => m.t === "field" && m.field?.kind === "select")).field).toMatchObject({
      label: "Colour", value: "Red",
      options: [{ label: "Red", disabled: false, selected: true }, { label: "Green", disabled: false, selected: false }, { label: "Grey", disabled: true, selected: false }, { label: "Blue", disabled: false, selected: false }],
    });
    w.send({ t: "choose", index: 2 });
    w.send({ t: "choose", index: 1 });
    await w.until("green", titled("chose g"));
    w.send({ t: "key", key: "ArrowDown" });
    await w.until("the next one that can be chosen", titled("chose b"));
    tap(w, 300, 280);
    await w.until("the date", (m) => m.t === "field" && m.field?.kind === "date");
    w.send({ t: "fill", text: "2026-12-25" });
    await w.until("the day", titled("day 2026-12-25"));
    tap(w, 60, 340);
    expect((await w.until("the notes", (m) => m.t === "field" && m.field?.multiline)).field).toMatchObject({ kind: "text", label: "Notes" });

    // Scrolling shows other pictures; a link opens the next page, and back returns.
    w.mark();
    const last = w.heard.findLast((m) => m.t === "picture")!.jpeg as Buffer;
    w.send({ t: "scroll", x: 0.5, y: 0.5, dx: 0, dy: 900 });
    await w.until("a scrolled picture", (m) => m.t === "picture" && !m.jpeg.equals(last));
    w.send({ t: "scroll", x: 0.5, y: 0.5, dx: 0, dy: -5000 });
    await Bun.sleep(500);
    tap(w, 60, 90);
    expect(await w.until("the second page", titled("Second"))).toMatchObject({ url: `${base}/second` });
    await w.until("a way back", (m) => m.t === "page" && m.title === "Second" && m.back === true);
    w.mark();
    w.send({ t: "back" });
    await w.until("the first page", titled("Home"));

    expect(await agentSees()).toBe(before);
    // Hidden: not in the list of tabs an agent's tools read.
    const tabs = (await (await fetch(`http://127.0.0.1:${chromePort()}/json/list`)).json()) as any[];
    expect(tabs.filter((t) => t.type === "page").map((t) => t.url)).not.toContain(`${base}/`);
    expect((await hidden()).length).toBe(1);
    await browserCall("Target.closeTarget", { targetId: agent });
    // In use: neither the user nor the board closes the browser under the page.
    expect((await user("POST", "/api/board-browsers/everyday/close", {})).status).toBe(409);
    await end(w);

    const kept = [d.log(), JSON.stringify(w.heard.map((m) => ({ ...m, jpeg: undefined })))].join("\n");
    expect(kept).not.toContain(SECRET);
    expect(d.log()).not.toContain("From the phone");
    expect(d.log()).not.toContain(base);
  });

  // While Chrome takes a sharp picture of a phone's or a Mac's fine screen, it counts places in other pixels, and it puts
  // the size from before the picture back afterwards.
  test("a tap or a new size around a sharp picture lands where it should", async () => {
    const id = await ticket("Sharp");
    const w = await visit(id, "/places", "Places", { ...VIEW, dpr: 2 });
    const shoot = async () => { w.mark(); w.send({ t: "hold", on: true }); await Bun.sleep(8); w.send({ t: "hold", on: false }); };
    for (let i = 0; i < 12; i++) {
      const x = 200 + i * 10;
      await shoot();
      await Bun.sleep((i % 4) * 12);
      w.send({ t: "tap", x: x / 800, y: 0.5 });
      expect((await w.until("the tap", (m) => m.t === "page" && m.title.startsWith("at "))).title).toBe(`at ${x},300`);
      await Bun.sleep(400);
    }
    const tab = (await hidden())[0]!.targetId;
    for (let i = 0; i < 6; i++) {
      const h = 500 + i * 10;
      await shoot();
      if (i % 2) await Bun.sleep(i * 4);
      w.send({ t: "size", ...VIEW, dpr: 2, h });
      await w.until("the new size", titled(`size 800x${h}`));
      await Bun.sleep(300);
      expect((await browserCall("Runtime.evaluate", { expression: "innerHeight", returnByValue: true }, tab)).result.value).toBe(h);
    }
    await end(w);
  });

  test("a page's scrollbar moves neither a tap nor a comment's box", async () => {
    const id = await ticket("Bar");
    const w = await visit(id, "/bar", "Bar");
    tap(w, 600, 450);
    expect((await w.until("the tap", (m) => m.t === "page" && m.title.startsWith("at "))).title).toBe("at 600,450");
    w.send({ t: "hold", on: true });
    await w.until("the sharp one", (m) => m.t === "picture" && m.sharp);
    w.send({ t: "pick", x: 300 / 800, y: 40 / 600 });
    expect((await w.until("the part", (m) => m.t === "part")).rect).toMatchObject({ x: 0.25, w: 0.25 });
    await end(w);
  });

  test("never more than one picture ahead, and none while hidden", async () => {
    const id = await ticket("Pictures");
    const w = window_(id, { seen: false });
    w.send({ t: "start", url: `${base}/`, ...VIEW });
    const first = await w.until("a picture", (m) => m.t === "picture");
    for (let i = 0; i < 10; i++) w.send({ t: "scroll", x: 0.5, y: 0.5, dx: 0, dy: 100 });
    await Bun.sleep(800);
    expect(w.heard.filter((m) => m.t === "picture").length).toBe(1);
    w.mark();
    w.send({ t: "seen", n: first.n });
    const next = await w.until("the newest one", (m) => m.t === "picture");
    expect(next.n).toBe(first.n + 1);
    w.send({ t: "show", on: false });
    w.send({ t: "seen", n: next.n });
    w.mark();
    w.send({ t: "scroll", x: 0.5, y: 0.5, dx: 0, dy: 300 });
    await Bun.sleep(700);
    expect(w.heard.filter((m) => m.t === "picture" && m.n > next.n)).toEqual([]);
    w.send({ t: "show", on: true });
    await w.until("a picture again", (m) => m.t === "picture" && m.n > next.n);
    // Every new page starts its pictures anew: the first tap on each shows at once, or a moment later.
    w.send({ t: "seen", n: w.heard.findLast((m) => m.t === "picture")!.n });
    await end(w);
    const v = await visit(id, "/", "Home");
    for (let i = 0; i < 8; i++) {
      tap(v, 60, 90);
      await v.until("the second page", titled("Second"));
      await v.until("its picture", (m) => m.t === "picture");
      v.mark();
      v.send({ t: "back" });
      await v.until("the first page", titled("Home"));
      await v.until("its picture", (m) => m.t === "picture");
      v.mark();
      v.send({ t: "scroll", x: 0.5, y: 0.5, dx: 0, dy: 700 });
      await v.until("the scrolled picture", (m) => m.t === "picture", 3_000);
      v.send({ t: "scroll", x: 0.5, y: 0.5, dx: 0, dy: -900 });
      await Bun.sleep(150);
    }
    await end(v);
  });

  test("comments: a sharp still picture, the part under a tap, and where it is after scrolling", async () => {
    const id = await ticket("Comments");
    const w = await visit(id, "/", "Home", { ...VIEW, dpr: 2 });
    w.mark();
    w.send({ t: "hold", on: true });
    expect(await w.until("the sharp one", (m) => m.t === "picture" && m.sharp)).toMatchObject({ w: 1600, h: 1200 });
    w.send({ t: "pick", x: 60 / 800, y: 40 / 600 });
    const { part, rect } = await w.until("the part", (m) => m.t === "part");
    expect(part).toMatchObject({ kind: "button", words: "Click me" });
    expect(rect).toMatchObject({ x: 20 / 800, y: 20 / 600, w: 200 / 800 });
    // Held: a tap does nothing.
    w.send({ t: "tap", x: 60 / 800, y: 40 / 600 });
    w.send({ t: "find", parts: [{ id: "m_a1", selector: part.selector, key: part.key }, { id: "m_b2", selector: "#gone", key: "p|gone|" }] });
    expect(await w.until("the marks", (m) => m.t === "parts")).toMatchObject({ found: [{ id: "m_a1", rect }], missing: ["m_b2"] });
    w.mark();
    w.send({ t: "scroll", x: 0.5, y: 0.5, dx: 0, dy: 15 });
    await w.until("a new sharp picture", (m) => m.t === "picture" && m.sharp);
    const moved = await w.until("the marks again", (m) => m.t === "parts" && m.found[0].rect.y < rect.y);
    expect(moved.found[0].rect.y).toBeCloseTo(5 / 600, 3);
    w.mark();
    w.send({ t: "hold", on: false });
    await w.until("live again", (m) => m.t === "picture" && !m.sharp);
    expect(w.heard.some(titled("clicked"))).toBe(false);
    await end(w);
  });

  test("a page's questions wait for the user", async () => {
    const id = await ticket("Questions");
    const w = await visit(id, "/ask", "Ask");
    tap(w, 60, 40);
    const q = await w.until("the question", (m) => m.t === "question");
    expect(q).toMatchObject({ kind: "confirm", text: "Delete it?" });
    // Nobody answers it for them, and a tap behind it does nothing.
    w.send({ t: "tap", x: 60 / 800, y: 100 / 600 });
    w.send({ t: "answer", id: "q99", ok: false });
    await Bun.sleep(1500);
    expect(w.heard.some((m) => m.t === "page" && m.title.startsWith("answer"))).toBe(false);
    w.send({ t: "answer", id: q.id, ok: true });
    await w.until("the answer", titled("answer true"));
    tap(w, 60, 100);
    const p = await w.until("the prompt", (m) => m.t === "question");
    expect(p).toMatchObject({ kind: "prompt", text: "Your name?", value: "Ann" });
    w.send({ t: "answer", id: p.id, ok: true, text: "Bo" });
    await w.until("what was said", titled("said Bo"));
    tap(w, 60, 160);
    await w.until("armed", titled("armed"));
    w.mark();
    w.send({ t: "go", url: `${base}/second` });
    const leave = await w.until("the leave question", (m) => m.t === "question");
    expect(leave.kind).toBe("leave");
    w.send({ t: "answer", id: leave.id, ok: true });
    await w.until("the next page", titled("Second"));
    await end(w);
  });

  test("a new window is asked about, then is the page until it is left", async () => {
    const id = await ticket("Windows");
    const w = await visit(id, "/windows", "Windows");
    tap(w, 60, 30);
    const q = await w.until("the window question", (m) => m.t === "question");
    expect(q).toMatchObject({ kind: "window", text: `${base}/second` });
    expect((await hidden()).length).toBe(1);
    w.send({ t: "answer", id: q.id, ok: true });
    await w.until("the new window", (m) => m.t === "page" && m.title === "Second" && m.back === true);
    expect((await hidden()).length).toBe(2);
    w.mark();
    w.send({ t: "back" });
    await w.until("the first page", titled("Windows"));
    await until(async () => (await hidden()).length === 1, 5_000, "the window to close");
    tap(w, 60, 30);
    const no = await w.until("the question again", (m) => m.t === "question");
    w.send({ t: "answer", id: no.id, ok: false });
    await Bun.sleep(400);
    expect((await hidden()).length).toBe(1);
    await end(w);
  });

  test("only web addresses open, whichever way a page goes there; nothing of Chrome's own hangs it", async () => {
    const id = await ticket("Addresses");
    for (const url of ["file:///etc/passwd", "chrome://settings", "javascript:alert(1)", "data:text/html,x", "about:blank"]) {
      const w = window_(id);
      w.send({ t: "start", url, ...VIEW });
      await w.until(url, error("address"));
      await w.cut();
    }
    expect(await hidden()).toEqual([]);
    const w = await visit(id, "/windows", "Windows");
    const refused = async (what: string) => {
      await w.until(what, error("address"));
      await Bun.sleep(300);
      expect(w.heard.findLast((m) => m.t === "page")).toMatchObject({ url: `${base}/windows` });
      const urls = (await hidden()).map((t) => t.url);
      expect([what, urls]).toEqual([what, [`${base}/windows`]]);
    };
    w.mark(); w.send({ t: "go", url: "file:///etc/passwd" }); await refused("the address field");
    // Chrome drops this one by itself, without a word to anybody.
    tap(w, 60, 100);
    await Bun.sleep(400);
    expect(w.heard.some((m) => m.t === "question")).toBe(false);
    expect((await hidden()).map((t) => t.url)).toEqual([`${base}/windows`]);
    tap(w, 60, 150); await refused("a link");
    tap(w, 60, 270); await refused("a redirect");
    w.mark(); w.send({ t: "go", url: `${base}/redirect-app` }); await refused("a redirect to an app");
    tap(w, 60, 460);
    await w.until("a page made up by a page", error("address"));
    await until(async () => (await hidden())[0]?.url === `${base}/windows`, 5_000, "the way back");
    await w.until("the page again", titled("Windows"));
    await Bun.sleep(300);
    const note = async (y: number, words: RegExp) => { tap(w, 60, y); await w.until(String(words), (m) => m.t === "note" && words.test(m.text)); };
    await note(210, /opens an app/);
    await until(async () => (await hidden())[0]?.url === `${base}/windows`, 5_000, "the way back");
    await Bun.sleep(500);
    await note(340, /can't pick a file/);
    await note(390, /can't be downloaded/);
    await note(510, /password in a box/);
    // Still alive, and a redirect to a web page is fine.
    w.mark(); w.send({ t: "go", url: `${base}/redirect` });
    expect(await w.until("the redirect", titled("Second"))).toMatchObject({ url: `${base}/second` });
    await end(w);
  });

  test("a page that doesn't answer is told, and the address field still works", async () => {
    const id = await ticket("Silent");
    const w = window_(id);
    const dead = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
    const gone = dead.port;
    dead.stop(true);
    w.send({ t: "start", url: `127.0.0.1:${gone}`, ...VIEW });
    expect((await w.until("nothing there", error("silent"))).text).toContain(`127.0.0.1:${gone}`);
    w.mark();
    w.send({ t: "go", url: `${base}/silent` });
    await w.until("nothing said", error("silent"), 20_000);
    w.mark();
    w.send({ t: "go", url: `${base}/second` });
    await w.until("another page", titled("Second"));
    w.mark();
    w.send({ t: "go", url: "http://no-such-host.invalid/" });
    await w.until("a page that isn't there", error("failed"));
    expect(w.heard.filter((m) => m.t === "picture" && m.jpeg.length < 1000)).toEqual([]);
    await end(w);
  });

  test("a field in a frame of another site, and a phone's touch", async () => {
    const id = await ticket("Frames");
    const w = await visit(id, "/frame", "Frame");
    // The frame's own process may take a moment.
    await until(async () => { tap(w, 180, 140); await Bun.sleep(400); return w.heard.findLast((m) => m.t === "field")?.field?.label === "Inside"; }, 10_000, "the field inside");
    w.send({ t: "text", text: "hello there" });
    await w.until("its value", (m) => m.t === "field" && m.field?.value === "hello there");
    w.mark();
    w.send({ t: "size", w: 390, h: 700, dpr: 2, phone: true });
    await w.until("the phone's picture", (m) => m.t === "picture" && m.w === 780 && m.h === 1400);
    w.mark();
    w.send({ t: "go", url: `${base}/` });
    await w.until("home", titled("Home"));
    w.mark();
    w.send({ t: "tap", x: 60 / 390, y: 40 / 700 });
    await w.until("the tap", titled("clicked"));
    await end(w);
  });

  // WhatsApp stayed on its loading screen: Chrome held the page's workers and told nobody.
  test("a page's workers run, those of a worker and of a frame of another site too", async () => {
    await visit(await ticket("Workers"), "/workers", "work: frame,nested,page");
  });

  test("a page can't notice it", async () => {
    const id = await ticket("Notices");
    const w = await visit(id, "/notices", "noticed: false");
    tap(w, 60, 40);
    await w.until("the field", (m) => m.t === "field" && m.field);
    w.send({ t: "text", text: "hello" });
    w.send({ t: "hold", on: true });
    w.send({ t: "pick", x: 0.1, y: 0.1 });
    await w.until("the part", (m) => m.t === "part");
    await Bun.sleep(1200);
    expect(w.heard.some(titled("noticed: true"))).toBe(false);
    // The page does notice when it is called: the check itself works.
    const tab = (await hidden())[0].targetId;
    const ws = new WebSocket(`ws://127.0.0.1:${chromePort()}/devtools/page/${tab}`);
    await new Promise((r) => (ws.onopen = r));
    ws.send(JSON.stringify({ id: 1, method: "Runtime.enable" }));
    await w.until("noticed", titled("noticed: true"));
    ws.close();
    await end(w);
  });

  test("a browser for one at a time: waits its turn, says who has it, gives it back", async () => {
    const [id, other] = [await ticket("Waiting"), await ticket("The other task")];
    expect((await user("PATCH", "/api/board-browsers/everyday", { sharing: "single" })).status).toBe(200);
    const devices = (action: string) => d.api("POST", `/api/profiles/${SLUG}/tickets/${other}/devices`, { action, names: ["everyday"], waitMs: 0 }, { [RUN]: `${SLUG}/${other}` });
    expect((await devices("take")).data).toMatchObject({ ok: true });
    const w = window_(id);
    w.send({ t: "start", url: `${base}/second`, ...VIEW });
    expect(await w.until("the wait", (m) => m.t === "wait")).toMatchObject({ by: { title: "The other task", board: "Browser trial" }, place: 1 });
    expect(w.heard.some((m) => m.t === "started")).toBe(false);
    await devices("release");
    await w.until("its turn", titled("Second"));
    const view = (await user("GET", "/api/devices")).data.find((x: any) => x.name === "everyday");
    expect(view.using).toMatchObject([{ id: `web:${id}`, title: "Waiting", kind: "web" }]);
    // The other task waits now, until the user leaves.
    expect((await devices("take")).data).toMatchObject({ ok: false, place: 1, usedBy: [{ title: "Waiting" }] });
    w.send({ t: "end" });
    await until(async () => (await devices("take")).data.ok, 10_000, "the turn to go on");
    expect(await hidden()).toEqual([]);
    await devices("release");
    // Leaving while waiting gives up the place in line.
    await devices("take");
    const w2 = window_(id);
    w2.send({ t: "start", url: `${base}/second`, ...VIEW });
    await w2.until("the wait", (m) => m.t === "wait");
    await w2.cut();
    await until(async () => (await user("GET", "/api/devices")).data.find((x: any) => x.name === "everyday").waiting.length === 0, 5_000, "the line to be empty");
    await devices("release");
    expect((await user("PATCH", "/api/board-browsers/everyday", { sharing: "shared" })).status).toBe(200);
  });

  test("a lost window comes back to the same page; one that doesn't loses the tab; a second one takes over", async () => {
    const id = await ticket("Lost");
    const w = await visit(id, "/", "Home");
    const { session } = w.heard.find((m) => m.t === "started")!;
    tap(w, 200, 160);
    await w.until("the box", (m) => m.t === "field" && !!m.field);
    w.send({ t: "text", text: "still here" });
    await w.until("the text", (m) => m.t === "field" && m.field?.value === "still here");
    const n = w.heard.findLast((m) => m.t === "picture")!.n;
    await w.cut();
    await Bun.sleep(1000);
    const back = window_(id);
    back.send({ t: "start", resume: session, ...VIEW });
    expect((await back.until("the same session", (m) => m.t === "started")).session).toBe(session);
    await back.until("the same text", (m) => m.t === "field" && m.field?.value === "still here");
    expect((await back.until("a picture", (m) => m.t === "picture")).n).toBeGreaterThan(n);

    // A second window: the first one is told, and has no way back.
    const second = window_(id);
    second.send({ t: "start", url: `${base}/second`, ...VIEW });
    expect(await back.until("the end", (m) => m.t === "closed")).toMatchObject({ why: "ended" });
    await second.until("its page", titled("Second"));
    expect((await hidden()).map((t) => t.url)).toEqual([`${base}/second`]);
    back.mark();
    back.send({ t: "start", resume: session, ...VIEW });
    expect(await back.until("no way back", (m) => m.t === "closed")).toMatchObject({ why: "ended" });
    await back.cut();

    // Gone for good: the tab goes too.
    await second.cut();
    await Bun.sleep(1000);
    expect((await hidden()).length).toBe(1);
    await until(async () => (await hidden()).length === 0, LOST_MS + 5_000, "the tab to go");
    const late = window_(id);
    late.send({ t: "start", resume: second.heard.find((m) => m.t === "started")!.session, ...VIEW });
    await late.until("too late", (m) => m.t === "closed");
  });

  test("closes when the board may no longer use its browser", async () => {
    const id = await ticket("Off the list");
    const added = (await user("POST", "/api/board-browsers", { name: "Other" })).data.added;
    const w = await visit(id, "/second", "Second");
    const w2 = window_(await ticket("Not on the list"));
    w2.send({ t: "start", url: `${base}/second`, browser: added, ...VIEW });
    await w2.until("a browser the board may not use", error("browser"));
    expect((await user("PATCH", `/api/profiles/${SLUG}`, { browsers: [{ kind: "board", id: added }] })).status).toBe(200);
    expect((await w.until("the end", (m) => m.t === "closed")).why).toBe("browser");
    await until(async () => (await hidden()).length === 0, 5_000, "the tab to close");
    expect((await user("PATCH", `/api/profiles/${SLUG}`, { browsers: null })).status).toBe(200);
    expect((await user("DELETE", `/api/board-browsers/${added}`)).status).toBe(200);
  });

  test("closes when nothing happens for long, and with the board", async () => {
    const id = await ticket("Endings");
    const w = await visit(id, "/second", "Second");
    expect((await w.until("idle", (m) => m.t === "closed", IDLE_MS + 10_000)).why).toBe("idle");
    expect(await hidden()).toEqual([]);
    const w2 = await visit(id, "/second", "Second");
    expect((await hidden()).length).toBe(1);
    // The board goes without a word, as in a crash: the tab is gone with it, the browser stays.
    d.kill("SIGKILL");
    await until(async () => (await hidden()).length === 0, 5_000, "the tab to close");
    await w2.over;
    await d.respawn();
    await until(async () => (await d.api("GET", "/api/board-browsers")).data.boardBrowsers[0]?.state !== "stopped", 15_000, "the browser again");
  });
});
