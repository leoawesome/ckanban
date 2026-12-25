// A comment on a web page names its part with the same words as one on a mockup. The page's script
// (rust/board/crates/browsers/src/browsers/web_tab/page.js) holds a copy of the mockup's code (web/src/features/files/
// mockFrame.ts); this asks both about every part of the same page in a real, throwaway Chrome. Skipped without Chrome.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withComments } from "../web/src/features/files/mockFrame";
import { CK } from "../web/src/features/files/mockParts";

setDefaultTimeout(30_000);
const CHROME = [process.env.CHROME_PATH, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium"].find((c) => c && existsSync(c));
const SCRIPT = readFileSync(join(import.meta.dir, "../rust/board/crates/browsers/src/browsers/web_tab/page.js"), "utf8");
const PAGE = `<!doctype html><meta charset=utf8><title>Parts</title><body><header id=top><h1>Orders <b>today</b></h1><nav><a href=#>Home</a> <a href=#>All | some</a></nav></header>
<main><section class=card><h2>Ann</h2><p>Two   lines<br>of text</p><button><svg width=10 height=10><rect width=10 height=10 /></svg> Edit</button><button aria-label="Remove"></button></section>
<section class=card><h2>Bo</h2><p>${"long words ".repeat(30)}</p><button>Edit</button><input placeholder="Search" id="a:b"><textarea>note</textarea><select><option>One<option>Two</select></section>
<table><tr><td>1<td>2</tr><tr><td>1<td>3</tr></table><ul><li>First<li>Second <em>one</em></ul><img alt="A picture" width=40 height=40><div style="width:60px;height:30px"></div></main>`;

let chrome: ReturnType<typeof Bun.spawn>;
let dir = "";
let port = "";
let site: ReturnType<typeof Bun.serve>;

beforeAll(async () => {
  if (!CHROME) return;
  dir = mkdtempSync(join(tmpdir(), "ck-parts-"));
  site = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(withComments(PAGE), { headers: { "content-type": "text/html" } }) });
  chrome = Bun.spawn([CHROME, "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${dir}`, "--no-first-run", "--no-default-browser-check", "--use-mock-keychain", "--window-size=1000,900", site.url.href], { stdout: "ignore", stderr: "ignore" });
  const file = join(dir, "DevToolsActivePort");
  for (let i = 0; i < 200 && !existsSync(file); i++) await Bun.sleep(50);
  port = readFileSync(file, "utf8").split("\n")[0]!;
});
afterAll(async () => {
  chrome?.kill();
  await chrome?.exited;
  site?.stop(true);
  if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 10 });
});

test.skipIf(!CHROME)("a part has the same kind, words, place and key as on a mockup", async () => {
  let tab: any;
  for (let i = 0; i < 100 && !tab; i++) { tab = ((await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as any[]).find((t) => t.title === "Parts"); if (!tab) await Bun.sleep(50); }
  const ws = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((r) => (ws.onopen = r));
  // The page is its own parent here: what the mockup's script tells the board's window goes through the page's own postMessage.
  const expression = `(async () => {
    const ck = ${SCRIPT};
    let said = null;
    const post = postMessage.bind(window);
    window.postMessage = (m) => { if (m.type === "pick") said = m; };
    const turn = () => new Promise((r) => { const c = new MessageChannel(); c.port1.onmessage = r; c.port2.postMessage(0); });
    post({ ck: ${JSON.stringify(CK)}, type: "show", on: true, list: [], at: null }, "*");
    for (let i = 0; i < 20; i++) await turn();
    const out = [];
    for (const el of document.querySelectorAll("body, body *:not(script)")) {
      el.scrollIntoView({ block: "nearest" });
      const r = el.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + Math.min(r.height / 2, 300);
      const at = document.elementFromPoint(x, y);
      if (!r.width || !r.height || !at) continue;
      said = null;
      at.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y }));
      const v = visualViewport;
      out.push({ mockup: said?.part ?? null, page: ck.pick(x / v.width, y / v.height).part });
    }
    return out;
  })()`;
  ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, awaitPromise: true, returnByValue: true } }));
  const r = await new Promise<any>((done) => (ws.onmessage = (e) => done(JSON.parse(String(e.data)))));
  const both: { mockup: any; page: any }[] = r.result.result.value;
  expect(both.length).toBeGreaterThan(25);
  expect(both.filter((b) => b.mockup).length).toBe(both.length);
  expect(new Set(both.map((b) => b.page.kind)).size).toBeGreaterThan(6);
  expect(both.map((b) => b.page)).toEqual(both.map((b) => b.mockup));
  ws.close();
});
