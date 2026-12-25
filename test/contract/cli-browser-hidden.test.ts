// `ckanban browser-mcp` in a hidden tab, against a real Chrome of its own (hidden, own temp profile, a page served from
// this Mac): a hidden tab is drawn while an AI works in it, and a tab can have phone size or a size of its own. The tools reach Chrome
// through a small go-between, which counts the thrown-away pictures, can leave them unanswered and can cut the connection.
// Without Chrome the tests are skipped.
import { afterAll, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Subprocess } from "bun";
import { CLI_CMD } from "./daemon";
import { REPO, type Sandbox, sandbox } from "./cli-support";

setDefaultTimeout(60_000);

const CHROME = [
  process.env.CHROME_PATH,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
].find((c) => c && existsSync(c));

const PHONE = "(This tab has phone size, 390x844";

let sb: Sandbox;
let chrome: Subprocess;
let site: ReturnType<typeof Bun.serve>;
let between: ReturnType<typeof Bun.serve>;
let board: ReturnType<typeof Bun.serve>;
let mcp: Subprocess<"pipe", "pipe", "ignore">;
let ask: (name: string, args?: unknown) => Promise<any>;
let url: string;
let chromePort: string;
/** What the board's sign-in pause saw of the page. */
let atSignIn: any;

/** The pictures only taken to draw the tab, as seen by the go-between: how many, how many at once, and whether they stay unanswered. */
const tiny = { count: 0, open: new Set<string>(), most: 0, stuck: false, sessions: new Set<string>() };
const links = new Set<any>();

const call = async (name: string, args: unknown = {}) => (await ask(name, args)).content.map((c: any) => c.text ?? "").join("\n") as string;
/** The board's live picture of a tab (`page_shot` in cdp.rs), over a connection of its own: its size. */
async function livePicture(path: string) {
  const tab = ((await (await fetch(`http://127.0.0.1:${chromePort}/json/list`)).json()) as any[]).find((t) => t.url === url + path);
  const ws = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((r) => (ws.onopen = r));
  const send = (method: string, params: any = {}) => { ws.send(JSON.stringify({ id: 1, method, params })); return new Promise<any>((r) => (ws.onmessage = (e) => r(JSON.parse(String(e.data)).result))); };
  const { clientWidth: width, clientHeight } = (await send("Page.getLayoutMetrics")).cssVisualViewport;
  const height = Math.min(clientHeight, width * 0.75);
  const shot = await send("Page.captureScreenshot", { format: "png", clip: { x: 0, y: 0, width, height, scale: 1 }, fromSurface: true });
  ws.close();
  return size({ content: [shot] });
}
/** A script's value, without the line about the tab's size. */
const js = async (f: string) => JSON.parse((await ask("browser_evaluate", { function: f })).content[0].text);
const size = (r: any) => { const b = Buffer.from(r.content[0].data, "base64"); return `${b.readUInt32BE(16)}x${b.readUInt32BE(20)}`; };
const timed = async (f: () => Promise<unknown>) => { const t = performance.now(); await f(); return performance.now() - t; };
const freshTab = () => call("browser_tabs", { action: "new", url });

function goBetween(port: string, path: string) {
  return Bun.serve<{ up: WebSocket; wait: string[]; tiny: Map<number, string> }>({
    hostname: "127.0.0.1", port: 0,
    fetch(req, server) {
      if (new URL(req.url).pathname === "/json/version") return Response.json({ webSocketDebuggerUrl: `ws://127.0.0.1:${server.port}${path}` });
      const data = { up: new WebSocket(`ws://127.0.0.1:${port}${path}`), wait: [] as string[], tiny: new Map<number, string>() };
      return server.upgrade(req, { data }) ? undefined : new Response("no", { status: 400 });
    },
    websocket: {
      maxPayloadLength: 64 << 20,
      open(ws) {
        links.add(ws);
        const { up, wait } = ws.data;
        up.onopen = () => { for (const m of wait.splice(0)) up.send(m); };
        up.onmessage = (e) => {
          const id = Number(String(e.data).match(/^\{"id":(\d+)/)?.[1]);
          const key = ws.data.tiny.get(id);
          if (key) tiny.open.delete(key);
          ws.send(String(e.data));
        };
        up.onclose = () => ws.close();
      },
      message(ws, m) {
        const v = JSON.parse(String(m));
        if (v.method === "Page.captureScreenshot" && v.params.quality === 1) {
          const key = `${v.sessionId}:${v.id}`;
          tiny.count++;
          tiny.sessions.add(v.sessionId);
          tiny.open.add(key);
          tiny.most = Math.max(tiny.most, tiny.open.size);
          if (tiny.stuck) return;
          ws.data.tiny.set(v.id, key);
        }
        if (ws.data.up.readyState === WebSocket.OPEN) ws.data.up.send(String(m));
        else ws.data.wait.push(String(m));
      },
      close(ws) { links.delete(ws); ws.data.up.close(); },
    },
  });
}

describe.skipIf(!CHROME)("a hidden tab of a board browser", () => {
  beforeAll(async () => {
    sb = sandbox("ck-hidden-");
    const real = join(sb.root, "chrome"), dir = join(sb.root, "between");
    for (const d of [real, dir]) mkdirSync(d, { recursive: true });
    const page = readFileSync(join(REPO, "test/fixtures/hidden-page.html"), "utf8");
    site = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(page, { headers: { "content-type": "text/html" } }) });
    url = `http://127.0.0.1:${site.port}/`;
    chrome = Bun.spawn([CHROME!, "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${real}`, "--no-first-run", "--no-default-browser-check", "--disable-gpu", "--disable-extensions",
      "--use-mock-keychain", "--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding", "--disable-background-timer-throttling", "--window-size=1000,800", "about:blank"], { stdout: "ignore", stderr: "ignore" });
    const file = join(real, "DevToolsActivePort");
    for (let i = 0; i < 300 && !existsSync(file); i++) await Bun.sleep(100);
    const [port, path] = readFileSync(file, "utf8").trim().split("\n");
    chromePort = port;
    between = goBetween(port, path);
    writeFileSync(join(dir, "DevToolsActivePort"), `${between.port}\n${path}\n`);
    board = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      async fetch(req) {
        if (!req.url.endsWith("/sign-in-pause")) return Response.json({ ok: true, single: true });
        const tab = ((await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as any[]).find((t) => t.url === `${url}sign-in`);
        const ws = new WebSocket(tab.webSocketDebuggerUrl);
        await new Promise((r) => (ws.onopen = r));
        ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression: "look()", returnByValue: true } }));
        atSignIn = await new Promise((r) => (ws.onmessage = (e) => r(JSON.parse(String(e.data)).result.result.value)));
        ws.close();
        return Response.json({ state: "done", siteName: "Trial", browser: "Hidden", waitedMs: 0, url: `${url}sign-in` });
      },
    });
    mcp = Bun.spawn([...CLI_CMD, "browser-mcp", "--id", "hidden", "--name", "Hidden", "--dir", dir, "--out", sb.root, "--claim", "s3cret"], { env: { ...sb.env, CKANBAN_PORT: String(board.port) }, cwd: sb.home, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
    const waiting = new Map<number, (v: any) => void>();
    void (async () => {
      let buf = "";
      const dec = new TextDecoder();
      for await (const chunk of mcp.stdout as any as AsyncIterable<Uint8Array>) {
        buf += dec.decode(chunk, { stream: true });
        for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
          const m = JSON.parse(buf.slice(0, nl));
          buf = buf.slice(nl + 1);
          waiting.get(m.id)?.(m);
        }
      }
    })();
    let id = 0;
    ask = async (name, args = {}) => {
      const n = ++id;
      const answer = new Promise<any>((r) => waiting.set(n, r));
      mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: n, method: "tools/call", params: { name, arguments: args } }) + "\n");
      mcp.stdin.flush();
      return (await answer).result;
    };
  });

  beforeEach(async () => {
    tiny.stuck = false;
    expect(await freshTab()).toContain("Page: Hidden trial");
  });

  afterAll(async () => {
    mcp?.kill();
    chrome?.kill();
    await chrome?.exited;
    for (const s of [site, between, board]) s?.stop(true);
    sb?.cleanup();
  });

  describe("is drawn while an AI works in it", () => {
    test("a list grows while a script or a wait runs, and the page is never told it is in front", async () => {
      const grow = async (wait: () => Promise<unknown>) => {
        const before = await js("() => { document.getElementById('end').scrollIntoView(); return list.children.length; }");
        await wait();
        expect(await js("() => list.children.length")).toBeGreaterThan(before);
      };
      await grow(() => call("browser_wait_for", { time: 1.5 }));
      await grow(() => call("browser_evaluate", { function: "() => new Promise((r) => setTimeout(r, 1500))" }));
      const n = await js("() => { document.getElementById('end').scrollIntoView(); return list.children.length; }");
      expect(await call("browser_wait_for", { text: `Post ${n + 10}`, timeout: 5 })).toStartWith("Ready.");
      expect(await js("() => [document.visibilityState, document.hasFocus(), seen]")).toEqual(["hidden", false, []]);
    });

    test("drawing goes on for about 2 seconds after an open, a click, a key and a script, then stops", async () => {
      for (const act of [
        () => call("browser_navigate", { url }),
        () => call("browser_click", { selector: "#box" }),
        () => call("browser_press_key", { key: "Tab" }),
        () => js("() => 1"),
      ]) {
        await Bun.sleep(2600);
        const quiet = tiny.count;
        await Bun.sleep(300);
        expect(tiny.count).toBe(quiet);
        await act();
        await Bun.sleep(1000);
        expect(tiny.count - quiet).toBeGreaterThanOrEqual(2);
      }
    });

    test("a page that opens while the last one is being drawn is drawn at once", async () => {
      for (let i = 0; i < 4; i++) {
        // The picture under way when a page goes away is never answered.
        const drawing = js("() => 1");
        await Bun.sleep(i * 15);
        await drawing;
        await (i % 2 ? call("browser_navigate", { url }) : call("browser_evaluate", { function: "() => { location.reload(); }" }));
        const before = tiny.count;
        await call("browser_wait_for", { time: 1.2 });
        expect(tiny.count - before).toBeGreaterThanOrEqual(2);
      }
    });

    test("one picture at a time, and no answer waits for one that hangs", async () => {
      await Bun.sleep(2600);
      Object.assign(tiny, { count: 0, most: 0, stuck: true });
      tiny.open.clear();
      expect(await timed(() => js("() => new Promise((r) => setTimeout(() => r(1), 700))"))).toBeLessThan(1500);
      expect(await timed(() => call("browser_click", { selector: "#box" }))).toBeLessThan(1500);
      expect(await timed(() => call("browser_press_key", { key: "Tab" }))).toBeLessThan(1500);
      expect(await timed(() => call("browser_snapshot"))).toBeLessThan(1500);
      expect(await timed(() => call("browser_wait_for", { time: 0.5 }))).toBeLessThan(1500);
      expect([tiny.count, tiny.most]).toEqual([1, 1]);
    });

    test("it stops when the run goes to another tab, and when the tab closes", async () => {
      const wait = call("browser_wait_for", { time: 3 });
      await Bun.sleep(700);
      await call("browser_tabs", { action: "new" });
      await Bun.sleep(2600);
      const after = tiny.count;
      await Bun.sleep(300);
      expect(tiny.count).toBe(after);
      await wait;
      await call("browser_navigate", { url });
      expect(await call("browser_tabs", { action: "close" })).toBe("Closed your tab.");
      await Bun.sleep(300);
      const closed = tiny.count;
      await Bun.sleep(700);
      expect(tiny.count).toBe(closed);
    });

    test("a tab that shows in the window is left alone", async () => {
      await fetch(`http://127.0.0.1:${chromePort}/json/new?${url}front`, { method: "PUT" });
      const line = (await call("browser_tabs", { action: "list" })).split("\n").find((l) => l.includes(`${url}front`))!;
      await call("browser_tabs", { action: "select", index: Number(line.split(":")[0]) });
      expect(await js("() => document.visibilityState")).toBe("visible");
      const before = tiny.count;
      await call("browser_wait_for", { time: 1 });
      expect(tiny.count).toBe(before);
    });
  });

  describe("can have phone size", () => {
    const DESKTOP = { w: 1000, touch: false };

    test("a page opened at phone size starts that way, and every answer says so", async () => {
      const open = await call("browser_navigate", { url, size: "phone", dark: true });
      expect(open).toContain("Page: Hidden trial");
      expect(open).toContain(PHONE);
      expect(await js("() => [startWidth, startTouch, look()]")).toEqual([390, true, { w: 390, h: 844, touch: true, dark: true }]);
      const shot = await ask("browser_take_screenshot");
      expect(size(shot)).toBe("390x844");
      expect(shot.content.at(-1).text).toContain(PHONE);
      for (const [name, args] of [["browser_snapshot", {}], ["browser_click", { selector: "#box" }], ["browser_click", { selector: "#none" }], ["browser_wait_for", { time: 0 }]] as const) expect(await call(name, args)).toContain(PHONE);
      // The next page in the same tab keeps it.
      expect(await call("browser_navigate", { url })).toContain(PHONE);
      expect(await js("() => startWidth")).toBe(390);
      expect(size(await ask("browser_take_screenshot", { fullPage: true }))).toStartWith("390x");
      expect(await js("() => look()")).toEqual({ w: 390, h: 844, touch: true, dark: true });
    });

    test("click, type and key land at phone size", async () => {
      await call("browser_navigate", { url, size: "phone" });
      expect(await call("browser_click", { selector: "#box" })).toStartWith("Clicked.");
      await call("browser_type", { selector: "#field", text: "hello" });
      await call("browser_press_key", { key: "x" });
      expect(await js("() => [document.getElementById('field').value, seen.filter((s) => s === 'tapped' || s.startsWith('key'))]")).toEqual(["hellox", ["tapped", "key x"]]);
    });

    test("a picture can change the size, back and forth, also while the tab is being drawn", async () => {
      for (let i = 0; i < 4; i++) {
        const wait = call("browser_wait_for", { time: 0.8 });
        await Bun.sleep(100 + i * 60);
        expect(size(await ask("browser_take_screenshot", { size: "phone", dark: false }))).toBe("390x844");
        expect(await js("() => look()")).toEqual({ w: 390, h: 844, touch: true, dark: false });
        await wait;
        const back = await ask("browser_take_screenshot", { size: "desktop" });
        expect(size(back)).toStartWith("1000x");
        expect(back.content.map((c: any) => c.text ?? "").join()).not.toContain(PHONE);
        expect(await js("() => look()")).toMatchObject(DESKTOP);
      }
    });

    test("the board's live picture and the drawing don't disturb each other", async () => {
      for (const [path, width, want] of [["live", 1000, /^1000x7/], ["live-phone", 390, /^390x29/]] as const) {
        await call("browser_navigate", { url: url + path, size: width === 390 ? "phone" : "desktop" });
        const wait = call("browser_wait_for", { time: 2 });
        const end = performance.now() + 1800;
        while (performance.now() < end) {
          expect(await livePicture(path)).toMatch(want);
          await Bun.sleep(Math.random() * 20);
        }
        await wait;
        expect(await js("() => look().w")).toBe(width);
      }
    });

    test("another tab keeps its width, and each tab keeps its own", async () => {
      await call("browser_navigate", { url: `${url}phone`, size: "phone" });
      expect(await freshTab()).not.toContain(PHONE);
      expect(await js("() => look()")).toMatchObject(DESKTOP);
      const line = (await call("browser_tabs", { action: "list" })).split("\n").find((l) => l.includes(`${url}phone`))!;
      expect(await call("browser_tabs", { action: "select", index: Number(line.split(":")[0]) })).toContain(PHONE);
      expect(await js("() => look().w")).toBe(390);
      // Desktop again after having been selected twice.
      expect(await call("browser_navigate", { url, size: "desktop" })).not.toContain(PHONE);
      expect(await js("() => [startWidth, startTouch]")).toEqual([1000, false]);
    });

    test("a tab reached anew after the connection broke has its size again", async () => {
      await call("browser_navigate", { url: `${url}again`, size: "phone", dark: true });
      for (const l of links) l.close();
      await Bun.sleep(300);
      const line = (await call("browser_tabs", { action: "list" })).split("\n").find((l) => l.includes(`${url}again`))!;
      expect(await call("browser_tabs", { action: "select", index: Number(line.split(":")[0]) })).toContain(PHONE);
      expect(await js("() => look()")).toEqual({ w: 390, h: 844, touch: true, dark: true });
    });

    test("a size of its own: with touch when narrow, and gone with desktop", async () => {
      const line = (s: string) => `(This tab has size ${s}. size "desktop" brings the normal window back.)`;
      expect(await call("browser_navigate", { url, size: "390x465" })).toEndWith(line("390x465 with touch"));
      expect(await js("() => [startWidth, startTouch, look().h]")).toEqual([390, true, 465]);
      expect(size(await ask("browser_take_screenshot"))).toBe("390x465");
      for (const [want, touch] of [["768x1024", true], ["1280x800", false], ["820x300", true]] as const) {
        const shot = await ask("browser_take_screenshot", { size: want });
        expect(size(shot)).toBe(want);
        expect(shot.content.at(-1).text).toBe(line(touch ? `${want} with touch` : want));
        const [w, h] = want.split("x").map(Number);
        expect(await js("() => look()")).toMatchObject({ w, h, touch });
      }
      expect(await call("browser_click", { selector: "#box" })).toStartWith("Clicked.");
      expect(await call("browser_take_screenshot", { size: "phone" })).toContain(PHONE);
      const back = await ask("browser_take_screenshot", { size: "desktop" });
      expect(size(back)).toStartWith("1000x");
      expect(back.content.length).toBe(2);
      expect(await js("() => look()")).toMatchObject(DESKTOP);
    });

    test("the user gets a normal page to sign in", async () => {
      await call("browser_navigate", { url: `${url}sign-in`, size: "phone" });
      const said = await call("browser_ask_sign_in", { site: "Trial" });
      expect(atSignIn).toMatchObject(DESKTOP);
      expect(said).toContain("back to its normal size");
      expect(said).not.toContain(PHONE);
    });

    test("a size it doesn't know opens nothing", async () => {
      const r = await ask("browser_navigate", { url: `${url}other`, size: "tablet" });
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toBe('size is "phone", "desktop" or width x height such as "390x465", each side 200 to 4000');
      expect(await js("() => location.pathname")).toBe("/");
    });
  });
});
