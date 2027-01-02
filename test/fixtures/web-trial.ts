/**
 * The browser on a ticket (features/webview) for real: a test daemon, a real Chrome with a throwaway profile as its board
 * browser, a small shop served from this Mac, and a ticket whose agent had two of its pages open. Used by
 * test/contract/web-tab-window.test.ts, and by hand:
 *
 *   bun test/fixtures/web-trial.ts        (in the background; prints the address to open, and goes with its process)
 *
 * It needs a server build and the packages of web/ (`cd web && bun install`). The web page is built from the source as it
 * is now, into a folder of its own: web/dist may be the live board's.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { Database } from "bun:sqlite";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { until, type Daemon } from "../contract/daemon";
import { startRoomDaemon } from "../contract/huddle-bots";
import { cagedChrome } from "./caged-chrome";
import { asUser, chromeLink } from "../contract/user-browser";

export const CHROME = [process.env.CHROME_PATH, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium"].find((c) => c && existsSync(c));
export const SLUG = "corner-bakery";
/** Stands in addresses of the shop: nothing the user sends or the browser keeps may hold it. */
export const SECRET = "tr1al-s3cret";

/** The history of a second browser: "ads" finds the first, and not the second. */
export const TRIAL_ADS = [
  { host: "app-ads.localhost", path: "/", title: "Bakery Ads", visits: 12, daysAgo: 2 },
  { host: "threads.localhost", path: "/", title: "Threads", visits: 90, daysAgo: 0 },
  { host: "news.localhost", path: "/terms", title: "Why small shops buy ads", visits: 1, daysAgo: 5 },
];

const cakes = [["Raspberry cake", "Serves 8", 32, "#f6b8c6"], ["Chocolate cake", "Serves 10", 38, "#8a5a41"], ["Lemon tart", "Serves 6", 21, "#f7d865"], ["Carrot cake", "Serves 8", 29, "#e6a05a"], ["Plum tart", "Serves 6", 24, "#7a4b78"]] as const;
const page = (title: string, body: string) => `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><title>${title}</title><style>
*{box-sizing:border-box}body{margin:0;background:#fffaf3;color:#3b2320;font:16px/1.5 Georgia,serif}nav{display:flex;gap:26px;padding:18px 40px;border-bottom:1px solid #f0dfcb;font:15px -apple-system,sans-serif}nav b{font:700 21px Georgia;margin-right:auto;color:#8c2f4b}nav a{color:inherit;text-decoration:none}
main{max-width:980px;margin:auto;padding:32px 40px;display:grid;grid-template-columns:minmax(0,1fr) 300px;gap:12px 40px;align-items:start}h1,p.k{grid-column:1/-1;margin:0;width:fit-content}h1{font-size:34px}.k{color:#7a5b50}.it{display:flex;gap:18px;align-items:center;padding:16px 0;border-top:1px solid #f0dfcb}.it i{width:84px;height:84px;border-radius:14px}.it div{flex:1}.it div *{display:block}.it small{color:#7a5b50}
.sum{background:#fff;border:1px solid #f0dfcb;border-radius:18px;padding:20px}.go{display:block;width:100%;border:0;border-radius:99px;background:#8c2f4b;color:#fff;font:600 16px -apple-system,sans-serif;padding:13px;margin-top:14px;text-align:center;text-decoration:none}
label{display:block;font:600 14px -apple-system,sans-serif;margin-top:14px}input,select,textarea{display:block;width:100%;margin-top:6px;border:1px solid #cfb296;background:#fff;border-radius:10px;padding:11px;font-size:16px}:focus{outline:2px solid #8c2f4b}
@media(max-width:700px){nav{padding:12px 16px}nav .h{display:none}main{padding:20px 16px;grid-template-columns:minmax(0,1fr)}.it i{width:64px;height:64px}h1{font-size:28px}}</style>
<nav><b>Corner Bakery</b><a class=h href=/cart>Cakes</a><a class=h>Bread</a><a href=/cart>Cart (4)</a></nav><main>${body}</main>`;
const sum = (go: string) => `<div class=sum>Cakes <b>$91</b><br>Delivery <b>$6</b><hr>Total <b>$97</b>${go}</div>`;
export const PAGES: Record<string, string> = {
  "/": page("Bakery Ads", `<h1>Bakery Ads</h1><p class=k>Three ads run this week.</p>`),
  "/cart": page("Your cart", `<h1>Your cart</h1><p class=k>We keep your cart for 7 days.</p><div>${[...cakes, ...cakes, ...cakes].map(([n, s, p, c]) => `<div class=it><i style="background:${c}"></i><div><b>${n}</b><small>${s}</small></div><button aria-label="One more" onclick="this.textContent=Number(this.textContent)+1">1</button><span>$${p}</span></div>`).join("")}</div>${sum(`<a class=go id=checkout href="/checkout?token=${SECRET}">Go to checkout</a><a class=go id=terms target=_blank href=/terms>Terms</a>`)}`),
  "/checkout": page("Checkout", `<h1>Checkout</h1><div><label>Name<input id=name></label><label>Password<input type=password id=pw></label><label>Cake<select id=cake onchange="document.title='Cake: '+value">${cakes.map(([n]) => `<option>${n}`).join("")}</select></label><label>Pick-up day<input type=date id=day onchange="document.title='Day: '+value"></label><label>Note<textarea id=note></textarea></label></div>${sum(`<button class=go id=order onclick="document.title=confirm('Place the order for $97?')?'Ordered':'Not ordered'">Place order</button>`)}`),
  "/login": page("Sign in", `<h1>Sign in</h1><form method=post action=/welcome><label>Password<input type=password id=pw name=p></label><button class=go id=in>Sign in</button></form>`),
  "/terms": page("Terms", `<h1>Terms</h1><p class=k>Cakes are eaten within two days.</p>`),
};

/** Made-up logins of the shop's members. The first two are saved in the browser by `Trial.saveLogins`. */
export const LOGINS = { "orders@example.com": "tr1al-pass-one", "sam@example.com": "tr1al-pass-two", "mei@example.com": "tr1al-pass-new" } as const;
const member = (name: string, password: string) => (LOGINS as Record<string, string>)[name] === password;
const field = (label: string, more: string) => `<label>${label}<input ${more}></label>`;
const form = (action: string, inside: string) => `<form method=post action=${action}>${inside}<button class=go id=in>Log in</button></form>`;
const email = field("Email", "type=email name=user id=user autocomplete=username"), password = field("Password", "type=password name=p id=pw autocomplete=current-password");
Object.assign(PAGES, {
  "/members": page("Members", `<h1>Supplier shop</h1><p class=k>Log in to order.</p>${form("/members", email + password)}`),
  // The name on one page, the password on the next.
  "/step": page("Step one", `<h1>Supplier shop</h1>${form("/step", email)}`),
  "/step-two": page("Step two", `<h1>Supplier shop</h1>${form("/step-two", password)}`),
  // A login made of a page's own parts, which says no without another page. One of its fields has an unlucky name.
  "/parts": page("Parts", `<h1>Supplier shop</h1><p id=no class=k></p><shop-login></shop-login><script>customElements.define("shop-login", class extends HTMLElement { connectedCallback() {
    this.attachShadow({ mode: "open" }).innerHTML = '<form><input type=hidden name=elements>${email}${password}<button class=go id=in>Log in</button></form>';
    this.shadowRoot.querySelector("form").onsubmit = (e) => { e.preventDefault(); no.textContent = "Wrong password"; };
  } })</script>`),
  // "Show password" by a second field in place of the first.
  "/show": page("Show", `<h1>Supplier shop</h1>${email}${password}<input id=shown aria-label=Shown style="display:none"><button id=eye type=button onclick="shown.value = pw.value; pw.style.display = 'none'; shown.style.display = ''; shown.focus()">Show password</button>`),
  // The same form in a frame of another site: "localhost" in a page of "127.0.0.1".
  "/framed": page("Framed", `<iframe id=f src="http://localhost:PORT/members" style="width:500px;height:480px;border:0"></iframe>`),
});

/** The shop: `close()` as a server that isn't running, `open()` on the same address again. */
function shop() {
  let port = 0;
  let s: ReturnType<typeof Bun.serve> | null = null;
  const open = () => {
    s = Bun.serve({ hostname: "127.0.0.1", port, async fetch(req) {
      const path = new URL(req.url).pathname;
      // A login without an end date, as many sites give.
      if (path === "/welcome" && req.method === "POST") return new Response(null, { status: 303, headers: { location: "/account", "set-cookie": "session_id=made-up-login; Path=/; HttpOnly" } });
      if (req.method === "POST" && ["/members", "/step", "/step-two"].includes(path)) {
        const f = await req.formData(), to = (location: string, cookie = "") => new Response(null, { status: 303, headers: { location, ...(cookie ? { "set-cookie": `${cookie}; Path=/` } : {}) } });
        const name = String(f.get("user") ?? /(?:^|; )step=([^;]*)/.exec(req.headers.get("cookie") ?? "")?.[1] ?? "");
        if (path === "/step") return to("/step-two", `step=${name}`);
        return member(name, String(f.get("p"))) ? to("/inside") : to(`${path}?wrong=1`);
      }
      if (path === "/inside") return new Response(page("Welcome back", `<h1>Welcome back</h1><p class=k>Your last order is on its way.</p>`), { headers: { "content-type": "text/html" } });
      if (path === "/account") return new Response(page("Your account", `<h1>${req.headers.get("cookie")?.includes("session_id=") ? "You are signed in" : "You are signed out"}</h1><a href=/cart>Your cart</a>`), { headers: { "content-type": "text/html" } });
      if (path === "/google") return Response.redirect("https://accounts.google.com/v3/signin/identifier?continue=x", 302);
      const html = PAGES[path];
      return html ? new Response(html.replace("PORT", String(port)), { headers: { "content-type": "text/html" } }) : new Response("no", { status: 404 });
    } });
    port = s.port!;
  };
  open();
  return { get url() { return `http://localhost:${port}`; }, open, close: () => s?.stop(true) };
}

async function setupStep<T>(name: string, work: Promise<T>, ms = 10_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Trial ${name} timed out after ${ms}ms`)), ms);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer!);
  }
}

const REPO = resolve(import.meta.dir, "..", "..");
/** The web page of the source as it is now; built once per state of the source (about 15 seconds). */
async function builtPage(): Promise<string> {
  const web = join(REPO, "web");
  let state = "production\n";
  for (const f of ["index.html", "package.json", "vite.config.ts"]) if (existsSync(join(web, f))) state += `${f} ${statSync(join(web, f)).mtimeMs}\n`;
  for (const root of ["src", "public"]) {
    if (!existsSync(join(web, root))) continue;
    for (const f of (readdirSync(join(web, root), { recursive: true }) as string[]).sort()) state += `${f} ${statSync(join(web, root, f)).mtimeMs}\n`;
  }
  const ours = `ck-web-trial-page-${Bun.hash(REPO).toString(36)}-`;
  const dir = join(tmpdir(), ours + Bun.hash(state).toString(36));
  const made = () => existsSync(join(dir, "index.html"));
  // One build at a time: test files that start together would each build the same page, too slow for their setup on a small machine.
  const lock = `${dir}.lock`;
  // Let waiters outlast the 120s build and still report a stuck lock before the 180s setup hook.
  const deadline = Date.now() + 130_000;
  let mine = false;
  while (!mine && !made()) {
    if (Date.now() >= deadline) throw new Error("Trial waiting for web build lock timed out");
    try {
      writeFileSync(lock, String(process.pid), { flag: "wx" });
      mine = true;
    } catch {
      let holder = 0;
      try { holder = Number(readFileSync(lock, "utf8")); } catch {}
      // Its builder was cut off.
      if (holder) try { process.kill(holder, 0); } catch { rmSync(lock, { force: true }); }
      await Bun.sleep(200);
    }
  }
  if (!mine) return dir;
  try {
    if (made()) return dir;
    const making = `${dir}.${process.pid}`;
    const p = Bun.spawn([process.execPath, "x", "vite", "build", "--outDir", making, "--emptyOutDir"], { cwd: web, env: { ...process.env, NODE_ENV: "production" }, stdout: "ignore", stderr: "pipe" });
    const [said, code] = await setupStep("Vite build", Promise.all([new Response(p.stderr).text(), p.exited]), 120_000)
      .catch((error) => { p.kill(); throw error; });
    if (code) throw new Error(`the web page didn't build:\n${said}`);
    for (const old of readdirSync(tmpdir())) if (old.startsWith(ours) && !old.includes(".")) rmSync(join(tmpdir(), old), { recursive: true, force: true });
    renameSync(making, dir);
  } finally {
    rmSync(lock, { force: true });
  }
  return dir;
}

/**
 * What only the user may do, the board doesn't let a Chrome do that a program drives. So a test's Chrome talks to it through
 * a go-between that counts as the user's own: this file, started through the link of user-browser.ts. `cut()` ends every
 * WebSocket through it, as a lost network does.
 */
async function front(board: string, page: string) {
  const p = Bun.spawn([chromeLink(), import.meta.path, "--front", board, page], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
  const { value } = await setupStep("front server port", p.stdout.getReader().read())
    .catch((error) => { p.kill(); throw error; });
  const port = Number(new TextDecoder().decode(value).trim());
  if (!port) {
    p.kill();
    throw new Error("Trial front server did not report a port");
  }
  return { url: `http://127.0.0.1:${port}`, stop: () => p.kill(), cut() { p.stdin.write("cut\n"); p.stdin.flush(); } };
}
async function serveFront(board: string, page: string) {
  type Data = { path: string; up?: WebSocket; wait: (string | Buffer)[] };
  const open = new Set<import("bun").ServerWebSocket<Data>>();
  const s = Bun.serve<Data>({
    hostname: "127.0.0.1", port: 0, idleTimeout: 0,
    async fetch(req, server) {
      const u = new URL(req.url), to = board + u.pathname + u.search;
      if (req.headers.get("upgrade") === "websocket") return server.upgrade(req, { data: { path: to.replace("http", "ws"), wait: [] } }) ? undefined : new Response("no", { status: 400 });
      if (!u.pathname.startsWith("/api/")) {
        const f = Bun.file(join(page, u.pathname === "/" ? "index.html" : u.pathname));
        return (await f.exists()) ? new Response(f) : new Response("no", { status: 404 });
      }
      const headers = new Headers(req.headers);
      headers.delete("host");
      if (headers.has("origin")) headers.set("origin", board);
      const r = await fetch(to, { method: req.method, headers, body: req.body, redirect: "manual", signal: req.signal, decompress: false } as RequestInit);
      return new Response(r.body, { status: r.status, headers: r.headers });
    },
    websocket: {
      maxPayloadLength: 64 << 20,
      open(ws) {
        open.add(ws);
        const up = (ws.data.up = new WebSocket(ws.data.path, { headers: { origin: board } } as any));
        up.binaryType = "arraybuffer";
        up.onopen = () => { for (const m of ws.data.wait.splice(0)) up.send(m); };
        up.onmessage = (e) => ws.send(e.data as string | ArrayBuffer);
        up.onclose = () => ws.close();
      },
      message(ws, m) { if (ws.data.up!.readyState === 1) ws.data.up!.send(m); else ws.data.wait.push(m); },
      close(ws) { open.delete(ws); ws.data.up?.close(); },
    },
  });
  process.stdout.write(`${s.port}\n`);
  for await (const _ of Bun.stdin.stream() as any) for (const ws of open) ws.close();
  process.exit(0);
}

export interface Trial {
  d: Daemon;
  shop: ReturnType<typeof shop>;
  id: string;
  /** The ticket's own address on the board, for a Chrome of a test. */
  ticket: string;
  /** The Chat page's address. */
  chat: string;
  /** The addresses the user's Chrome windows opened at (stand-ins). */
  windows(): string[];
  /** Ends the connections of the page, as a lost network does. */
  cut(): void;
  /** One more board browser with a Chrome history of its own; its id. */
  another(name: string, pages: { path: string; host?: string; title: string; visits: number; daysAgo: number }[]): Promise<string>;
  /** One call to the board browser, or to a tab in it. */
  call(method: string, params?: object, tab?: string): Promise<any>;
  /** Saves the first two of `LOGINS` in the board browser, for the shop's address, as Chrome's own password page does. */
  saveLogins(): Promise<void>;
  /** The agent starts to work, with a tab of its own open on `path`; its tab's id. */
  work(path: string): Promise<string>;
  /** The secret of the run that works. */
  secret(): string;
  rest(): Promise<void>;
  stop(): Promise<void>;
}

export async function startTrial(): Promise<Trial> {
  const built = await builtPage();
  const site = shop();
  // The Chrome window of a sign-in (no debugging port) is a stand-in that only notes its address: none shows on this screen.
  // A script in Chrome's place: the board would otherwise make a copy of the whole app for this data folder.
  const bin = mkdtempSync(join(tmpdir(), "ck-web-trial-"));
  writeFileSync(join(bin, "google-chrome"), `#!/bin/sh\ncase "$*" in *--remote-debugging-port*) ${cagedChrome(CHROME!)} --disable-gpu --disable-extensions "$@";; esac\nfor a in "$@"; do last="$a"; done\necho "$last" >> "${join(bin, "windows")}"\nexec sleep 1800\n`);
  chmodSync(join(bin, "google-chrome"), 0o755);
  try {
    return await startBoard(site, bin, built);
  } catch (error) {
    site.close();
    rmSync(bin, { recursive: true, force: true });
    throw error;
  }
}

async function startBoard(site: Trial["shop"], bin: string, built: string): Promise<Trial> {
  // Only the Chat page has the browser beside the chat.
  const d = await startRoomDaemon({ fakeMode: "slow", env: { FAKE_SLOW_MS: "3600000", CKANBAN_CHROME_BIN: join(bin, "google-chrome") }, before({ home }) {
    // A board in use: no first-start notice.
    writeFileSync(join(home, "helper-state.json"), JSON.stringify({ noticeSeenAt: new Date().toISOString() }) + "\n");
  } });
  try {
    return await configureTrial(d, site, bin, built);
  } catch (error) {
    await d.stop();
    throw error;
  }
}

async function configureTrial(d: Daemon, site: Trial["shop"], bin: string, built: string): Promise<Trial> {
  const api = (method: string, path: string, body?: unknown) => setupStep(`${method} ${path}`, d.api(method, path, body));
  const ok = async (r: Promise<{ status: number; data: any; text: string }>) => { const a = await r; if (a.status >= 300) throw new Error(`${a.status} ${a.text}`); return a.data; };
  await ok(api("POST", "/api/profiles", { name: "Corner bakery", path: d.project }));
  await ok(api("PATCH", "/api/chat-page", { on: true, home: SLUG }));
  await until(async () => (await api("GET", "/api/board-browsers")).data.boardBrowsers.length === 1, 15_000, "the Everyday browser");
  const id = (await ok(api("POST", `/api/profiles/${SLUG}/tickets`, { title: "Cart keeps its cakes after a reload", body: "The cart is empty after a reload." }))).id as string;
  const at = `/api/profiles/${SLUG}/tickets/${id}`;
  const dir = join(d.home, "profiles", SLUG, "tickets", id, "browser-pages");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "everyday.json"), JSON.stringify({ at: Date.now(), urls: [`${site.url}/cart`, `${site.url}/terms`] }));
  const port = async () => {
    const f = Bun.file(join(d.home, "browsers", "everyday", "DevToolsActivePort"));
    return (await until(async () => ((await f.exists()) ? await f.text() : ""), 15_000, "the board's Chrome")).split("\n");
  };
  const call: Trial["call"] = async (method, params = {}, tab) => {
    const [p, path] = await port();
    const ws = new WebSocket(`ws://127.0.0.1:${p}${tab ? `/devtools/page/${tab}` : path}`);
    await new Promise((yes, no) => { ws.onopen = yes; ws.onerror = () => no(new Error(`no answer to ${method}`)); });
    ws.send(JSON.stringify({ id: 1, method, params }));
    const r = await new Promise<any>((done) => { ws.onmessage = (e) => { const m = JSON.parse(String(e.data)); if (m.id === 1) done(m.result); }; });
    ws.close();
    return r;
  };
  const go = await front(d.url, built);
  let secret = "";
  const earlier = new Set<string>();
  const others: string[] = [];
  return {
    d, shop: site, id, call, cut: go.cut,
    ticket: `${go.url}/#/${SLUG}/${id}`,
    chat: `${go.url}/#/~chat`,
    windows: () => (existsSync(join(bin, "windows")) ? readFileSync(join(bin, "windows"), "utf8").split("\n").filter(Boolean) : []),
    async work(path) {
      await ok(d.api("POST", `${at}/chat`, { text: "Look at the cart in the browser." }));
      // The run's own browser tools, by hand: they hold the browser with the run's secret and say which tab is theirs.
      earlier.add(secret);
      secret = await until(async () => {
        const f = Bun.file(d.env.FAKE_ARGS_FILE);
        if (!(await f.exists())) return null;
        for (const l of (await f.text()).split("\n").filter(Boolean)) {
          const { args } = JSON.parse(l), i = args.indexOf("--mcp-config");
          const a: string[] | undefined = i < 0 ? undefined : JSON.parse(args[i + 1]).mcpServers?.["browser-everyday"]?.args;
          const got = a?.includes("--claim") ? a[a.indexOf("--claim") + 1]! : "";
          if (got && !earlier.has(got)) return got;
        }
      }, 15_000, "the run's Claude");
      await ok(d.api("POST", "/api/board-browsers/everyday/claim", { token: secret }));
      const { targetId } = await call("Target.createTarget", { url: site.url + path });
      await ok(d.api("POST", "/api/board-browsers/everyday/tab", { token: secret, target: targetId }));
      return targetId;
    },
    async another(name, pages) {
      const { added } = await ok(asUser(d.url, "POST", "/api/board-browsers", { name }));
      const dir = join(d.home, "browsers", added, "Default");
      mkdirSync(dir, { recursive: true });
      // The columns of Chrome's own file that the board reads. Any name before ".localhost" is this Mac.
      const db = new Database(join(dir, "History"));
      db.run("CREATE TABLE urls(id INTEGER PRIMARY KEY, url LONGVARCHAR, title LONGVARCHAR, visit_count INTEGER, last_visit_time INTEGER, hidden INTEGER DEFAULT 0)");
      for (const p of pages) db.run("INSERT INTO urls(url, title, visit_count, last_visit_time) VALUES(?, ?, ?, ?)", [`http://${p.host ?? "localhost"}:${new URL(site.url).port}${p.path}`, p.title, p.visits, (Date.now() - p.daysAgo * 86_400_000 + 11_644_473_600_000) * 1000]);
      db.close();
      others.push(added);
      return added;
    },
    async saveLogins() {
      const { targetId } = await call("Target.createTarget", { url: "chrome://password-manager/passwords" });
      const js = (expression: string) => call("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, targetId);
      await until(async () => (await js("typeof chrome.passwordsPrivate?.addPassword")).result.value === "function", 10_000, "Chrome's password page");
      for (const [username, password] of Object.entries(LOGINS).slice(0, 2)) {
        const r = await js(`chrome.passwordsPrivate.addPassword(${JSON.stringify({ url: `${site.url}/`, username, password, note: "", useAccountStore: false })}).then(() => "ok", (e) => e.message)`);
        if (r.result.value !== "ok") throw new Error(`not saved: ${r.result.value}`);
      }
      await call("Target.closeTarget", { targetId });
    },
    secret: () => secret,
    async rest() {
      await ok(d.api("POST", `${at}/stop`, {}));
      await until(async () => !(await d.api("GET", at)).data.running, 15_000, "the run to end");
    },
    async stop() {
      for (const b of ["everyday", ...others]) await asUser(d.url, "POST", `/api/board-browsers/${b}/close`, {}).catch(() => {});
      // One that is still in use isn't closed that way.
      await call("Browser.close").catch(() => {});
      go.stop();
      await d.stop();
      site.close();
      rmSync(bin, { recursive: true, force: true });
    },
  };
}

if (process.argv[2] === "--front") {
  await serveFront(process.argv[3], process.argv[4]);
} else if (import.meta.main) {
  const server = ["debug", "release"].map((k) => join(REPO, "rust/target", k, "ckanban-rs")).filter((f) => existsSync(f)).sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
  if (!CHROME || !server || !existsSync(join(REPO, "web/node_modules"))) {
    console.error("This needs Google Chrome, a server build (cd rust && ~/.cargo/bin/cargo build) and the packages of web/ (cd web && bun install).");
    process.exit(1);
  }
  // Read by test/contract/daemon.ts when it is loaded: this file starts itself again with it.
  if (!process.env.CKANBAN_CONTRACT_DAEMON) {
    const p = Bun.spawn([process.execPath, import.meta.path], { env: { ...process.env, CKANBAN_CONTRACT_DAEMON: JSON.stringify([server, "dev"]), CKANBAN_CONTRACT_CLI: JSON.stringify([server]) }, stdio: ["ignore", "inherit", "inherit"] });
    for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(sig, () => p.kill());
    process.exit(await p.exited);
  }
  const t = await startTrial();
  await t.another("Bakery ads", TRIAL_ADS);
  console.log(`Trial board: ${t.ticket}\nIts Chat page: ${t.chat}\nThe shop: ${t.shop.url}/cart, for its members ${t.shop.url}/members. Stop it with: kill ${process.pid}`);
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(sig, () => void t.stop().then(() => process.exit(0)));
  await t.d.exited();
}
