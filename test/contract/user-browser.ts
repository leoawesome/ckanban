// Sends one request the way the user's own web browser would, for routes marked "user only" in contracts/api.md.
// The daemon decides who is on the other end of a local connection by the process that holds it (`ps` shows its
// executable path), and only a web browser it didn't start counts as the user. So the request is sent by a short-lived
// Bun process started through a symlink named "Google Chrome": no real browser is opened or touched.
// Run as a script (the child) it sends the request given as JSON in argv[2] and prints the answer as JSON.
import { mkdtempSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface UserAnswer<T = any> {
  status: number;
  data: T;
  text: string;
  headers: Record<string, string>;
}

/**
 * Time limit for a test that sends many requests through `asUser`. Each one is a new connection, so the daemon looks up
 * its caller each time (rust/src/guard.rs). With lsof and ps that took 3.5-9 s in a full parallel test run (measured on
 * 2026-12-13, t_20261213_fxd8), so a test with 10-16 of them went past bun's 60 s. Since t_20261216_9f7b the daemon asks
 * the system directly (about 15 ms, 250 ms at a load of 60), but the limit stays for very busy Macs.
 */
export const MANY_USER_REQUESTS_MS = 180_000;

let link: string | null = null;

/** The symlink, made once per test process; the folder sits in the temp folder like the daemons' own. */
export function chromeLink(): string {
  if (link) return link;
  const dir = mkdtempSync(join(tmpdir(), "ck-contract-userbrowser-"));
  link = join(dir, "Google Chrome");
  symlinkSync(process.execPath, link);
  return link;
}

/** A request from "the user's browser": the board's Origin plus a JSON body when given. `noOrigin`: as a real browser
 * sends a same-origin GET (fetch from the board's own page), with no Origin header. `headers`: more headers to send,
 * such as a run's, to check the browser's request is still refused with them. */
export async function asUser<T = any>(
  base: string,
  method: string,
  path: string,
  body?: unknown,
  opts: { noOrigin?: boolean; headers?: Record<string, string> } = {},
): Promise<UserAnswer<T>> {
  const req = {
    url: base + path,
    method,
    headers: { ...(opts.noOrigin ? {} : { origin: base }), ...(body === undefined && method === "GET" ? {} : { "content-type": "application/json" }), ...opts.headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  };
  const p = Bun.spawn([chromeLink(), import.meta.path, JSON.stringify(req)], { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`user browser request failed (${code}): ${err}`);
  const r = JSON.parse(out) as { status: number; text: string; headers: Record<string, string> };
  let data: any = null;
  try {
    data = r.text ? JSON.parse(r.text) : null;
  } catch {}
  return { ...r, data };
}

/** One request of `asUserSession`: `origin` false sends none (a same-origin GET). */
export interface SessionStep {
  method: string;
  path: string;
  body?: unknown;
  origin?: boolean;
}

/** Several requests from "the user's browser" one after another over one kept-open connection, as the board's page
 * sends them, with the headers a real browser adds to each (`Sec-Fetch-Mode`, a Mozilla user agent). Each answer has
 * `ms`, the time it took. */
export async function asUserSession(base: string, steps: SessionStep[]): Promise<(UserAnswer & { ms: number })[]> {
  const reqs = steps.map((s) => ({
    url: base + s.path,
    method: s.method,
    headers: {
      "sec-fetch-mode": "cors",
      "user-agent": "Mozilla/5.0 (Macintosh) contract-test",
      ...(s.origin === false ? {} : { origin: base }),
      ...(s.body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: s.body === undefined ? undefined : JSON.stringify(s.body),
  }));
  const p = Bun.spawn([chromeLink(), import.meta.path, JSON.stringify(reqs)], { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`user browser requests failed (${code}): ${err}`);
  return (JSON.parse(out) as { status: number; text: string; headers: Record<string, string>; ms: number }[]).map((r) => {
    let data: any = null;
    try {
      data = r.text ? JSON.parse(r.text) : null;
    } catch {}
    return { ...r, data };
  });
}

if (import.meta.main) {
  const arg = JSON.parse(process.argv[2]!);
  const answers = [];
  // An array is a session: Bun's fetch keeps the connection open between them.
  for (const req of Array.isArray(arg) ? arg : [arg]) {
    const t = performance.now();
    const res = await fetch(req.url, { method: req.method, headers: req.headers, body: req.body, keepalive: true });
    const text = res.headers.get("content-type")?.includes("image/") ? `<${(await res.arrayBuffer()).byteLength} bytes>` : await res.text();
    answers.push({ status: res.status, text, headers: Object.fromEntries(res.headers), ms: Math.round(performance.now() - t) });
  }
  process.stdout.write(JSON.stringify(Array.isArray(arg) ? answers : answers[0]));
}
