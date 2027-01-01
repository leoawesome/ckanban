// A page open in a board browser: the board starts a stand-in Chrome (live-chrome.ts) and the requests come from a
// program below that one, as a real Chrome's network process sends them. The daemon looks at the process behind a
// connection, so nothing else can stand in for it.
import { tmpdir } from "node:os";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import type { Daemon } from "./daemon";
import { LIVE_CHROME } from "./live-chrome";
import type { UserAnswer } from "./user-browser";

// Board Chrome's network helper has no Google Chrome.app in its path.
function boardHelperLink(): string {
  const root = mkdtempSync(join(tmpdir(), "ck-contract-boardbrowser-"));
  const helper = "Google Chrome Helper (Aperitif)";
  const dir = join(root, "Board Chrome.app", "Contents", "Helpers", helper + ".app", "Contents", "MacOS");
  mkdirSync(dir, { recursive: true });
  const link = join(dir, helper);
  symlinkSync(process.execPath, link);
  return link;
}

/** `google-chrome` for a daemon's `stubs`: LIVE_CHROME that also sends the request it is given at `/page`. */
export const pageChrome = () => LIVE_CHROME.replace(
  `const u = new URL(req.url);`,
  `const u = new URL(req.url);
  if (u.pathname === "/page") return req.text().then((t) => { const p = Bun.spawn([${JSON.stringify(boardHelperLink())}, ${JSON.stringify(join(import.meta.dir, "user-browser.ts"))}, t], { stdout: "pipe", stderr: "inherit" }); return new Response(p.stdout); });`,
);

/** Sends one request as the board's page in board browser `id` does: an Origin on all but a GET, and a browser's headers. */
export async function asBoardBrowser<T = any>(d: Daemon, id: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<UserAnswer<T>> {
  const port = readFileSync(join(d.home, "browsers", id, "DevToolsActivePort"), "utf8").split("\n")[0];
  const upgrade = headers.upgrade !== undefined;
  const req = {
    url: d.url + path, method,
    headers: { "user-agent": "Mozilla/5.0 (Macintosh) contract-test", "sec-fetch-mode": upgrade ? "websocket" : "cors", ...(method === "GET" && !upgrade ? {} : { origin: d.url }), ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  };
  const r = JSON.parse(await (await fetch(`http://127.0.0.1:${port}/page`, { method: "POST", body: JSON.stringify(req) })).text());
  let data: any = null;
  try { data = JSON.parse(r.text); } catch {}
  return { ...r, data };
}
