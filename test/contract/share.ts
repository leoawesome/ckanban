// Sharing a ticket by link, from the outside (contracts/api.md "Sharing a ticket"): a stand-in Cloudflare, a board whose
// web address is set up on it, and a colleague's browser on the share port. Imports nothing from src/ or web/.
import { expect } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon, type StartOptions, until } from "./daemon";
import { startAgentDaemon } from "./huddle-bots";
import { Scripts, scriptDir } from "./runs";
import { asUser } from "./user-browser";

export const KEY = "contract-key-0123456789abcdefXYZ";
export const HOST = "leo.contract.dev";
export const SHARE_HOST = "leo-share.contract.dev";
const TEAM = "contract-team.cloudflareaccess.com";

export interface DnsRecord { id: string; name: string; type: string; content: string; comment?: string }

/** Cloudflare's API as the setup and the share address use it. `lists`: every ingress list written, oldest first. */
export function fakeCloudflare() {
  const cf = {
    tunnels: new Map<string, { name: string; deleted: boolean }>(),
    records: [] as DnsRecord[],
    lists: [] as { hostname?: string; service: string }[][],
    calls: [] as string[],
    /** The next writes of the list fail while this is set. */
    failLists: false,
    next: 0,
    url: "",
    stop: () => {},
  };
  const kept = { policies: new Map<string, any>(), apps: new Map<string, any>() };
  const ok = (result: unknown) => Response.json({ success: true, errors: [], result });
  const no = (status: number, message: string) => Response.json({ success: false, errors: [{ code: 1, message }], result: null }, { status });
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const u = new URL(req.url);
      if (u.pathname === "/certs") return Response.json({ keys: [] });
      if (req.headers.get("authorization") !== `Bearer ${KEY}`) return no(401, "Invalid API Token");
      const p = u.pathname.replace(/^\/client\/v4/, "").split("/").filter(Boolean);
      const m = req.method;
      const body: any = m === "GET" || m === "DELETE" ? null : await req.json();
      const id = () => `id${++cf.next}`;
      if (m !== "GET") cf.calls.push(`${m} ${p.join("/")}`);
      if (m === "GET" && p.join("/") === "user/tokens/verify") return ok({ id: "t", status: "active" });
      if (m === "GET" && p[0] === "zones" && p.length === 1)
        return ok(u.searchParams.get("name") === "contract.dev" ? [{ id: "z1", name: "contract.dev", status: "active", account: { id: "acc" } }] : []);
      if (m === "GET" && p[3] === "organizations") return ok({ auth_domain: TEAM });
      if (p[2] === "cfd_tunnel") {
        const t = p[3] ? cf.tunnels.get(p[3]) : undefined;
        if (m === "GET" && p.length === 3) return ok([...cf.tunnels].filter(([, v]) => !v.deleted && v.name === u.searchParams.get("name")).map(([k, v]) => ({ id: k, name: v.name })));
        if (m === "POST" && p.length === 3) {
          const k = id();
          cf.tunnels.set(k, { name: body.name, deleted: false });
          return ok({ id: k, name: body.name });
        }
        if (!t) return no(404, "tunnel not found");
        if (m === "GET" && p.length === 4) return ok({ id: p[3], status: "healthy" });
        if (m === "PUT" && p[4] === "configurations") {
          if (cf.failLists) return no(500, "Cloudflare is having a bad day");
          cf.lists.push(body.config.ingress);
          return ok({});
        }
        if (m === "GET" && p[4] === "token") return ok(`tunnel-token-${p[3]}`);
        if (m === "DELETE" && p[4] === "connections") return ok(null);
        if (m === "DELETE" && p.length === 4) return (t.deleted = true), ok({});
      }
      if (p[0] === "zones" && p[2] === "dns_records") {
        if (m === "GET") return ok(cf.records.filter((r) => r.name === u.searchParams.get("name")));
        const row = { name: body?.name, type: body?.type, content: body?.content, comment: body?.comment };
        if (m === "POST") {
          const r = { id: id(), ...row };
          cf.records.push(r);
          return ok(r);
        }
        if (!cf.records.some((r) => r.id === p[3])) return no(404, "Record does not exist.");
        if (m === "PUT") return (cf.records = cf.records.map((r) => (r.id === p[3] ? { id: r.id, ...row } : r))), ok({ id: p[3] });
        if (m === "DELETE") return (cf.records = cf.records.filter((r) => r.id !== p[3])), ok({ id: p[3] });
      }
      if (p[2] === "access" && (p[3] === "policies" || p[3] === "apps")) {
        const all = kept[p[3]];
        if (m === "POST") {
          const k = id();
          all.set(k, body);
          return ok({ id: k, aud: `aud-${k}` });
        }
        if (!all.has(p[4]!)) return no(404, "not found");
        if (m === "PUT") return all.set(p[4]!, body), ok({ id: p[4], aud: `aud-${p[4]}` });
        if (m === "DELETE") return all.delete(p[4]!), ok({});
      }
      return no(400, `fake Cloudflare doesn't know ${m} ${u.pathname}`);
    },
  });
  cf.url = `http://127.0.0.1:${server.port}`;
  cf.stop = () => void server.stop(true);
  return cf;
}
export type FakeCloudflare = ReturnType<typeof fakeCloudflare>;

export interface ShareBoard {
  d: Daemon;
  cf: FakeCloudflare;
  s: Scripts;
  root: string;
  slug: string;
  stop(): Promise<void>;
}

/** The page's build as `bun run build:web` leaves it, with a stand-in for the colleague's page. */
function standInPage(root: string): string {
  const repo = join(root, "repo");
  mkdirSync(join(repo, "web", "dist", "assets"), { recursive: true });
  writeFileSync(join(repo, "web", "index.html"), "<!doctype html>");
  writeFileSync(join(repo, "web", "dist", "index.html"), "<!doctype html><title>the board's own page</title>");
  writeFileSync(join(repo, "web", "dist", "share.html"), '<!doctype html><title>Shared ticket</title><script type="module" src="/assets/share.js"></script>');
  writeFileSync(join(repo, "web", "dist", "assets", "share.js"), "console.log(1)");
  writeFileSync(join(repo, "web", "dist", "icon-192.png"), "png");
  writeFileSync(join(repo, "web", "dist", "sw.js"), "// the board's service worker");
  return repo;
}

/** A board with one profile whose web address is set up on the stand-in Cloudflare. */
export async function shareBoard(name: string, opts: StartOptions & { setup?: boolean } = {}): Promise<ShareBoard> {
  const root = mkdtempSync(join(tmpdir(), "ck-contract-share-"));
  const stub = join(root, "cloudflared");
  writeFileSync(stub, "#!/bin/sh\nexec sleep 600\n");
  chmodSync(stub, 0o755);
  const cf = fakeCloudflare();
  const s = new Scripts(scriptDir(root));
  const d = await startAgentDaemon({
    ...opts,
    env: {
      CKANBAN_CF_API: `${cf.url}/client/v4`, CKANBAN_CF_CERTS_URL: `${cf.url}/certs`, CKANBAN_CLOUDFLARED: stub, CKANBAN_REPO: standInPage(root),
      FAKE_SCRIPT_DIR: s.dir, FAKE_TRANSCRIPT: "1", CKANBAN_SHARE_UNDO_MS: "1500", ...opts.env,
    },
  });
  const made = await d.api("POST", "/api/profiles", { name, path: d.project });
  expect(made.status).toBe(201);
  if (opts.setup !== false) await setUp(d);
  return {
    d, cf, s, root, slug: made.data.slug,
    async stop() {
      await d.stop();
      cf.stop();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

export async function setUp(d: Daemon) {
  expect((await asUser(d.url, "POST", "/api/remote/cloudflare/key", { key: KEY })).status).toBe(200);
  expect((await asUser(d.url, "POST", "/api/remote/cloudflare/setup", { hostname: HOST, emails: ["owner@example.com"] })).status).toBe(202);
  await until(async () => (await d.api("GET", "/api/remote/cloudflare")).data.ready, 30_000, "the web address");
}

export const user = <T = any>(b: ShareBoard, method: string, path: string, body?: unknown) => asUser<T>(b.d.url, method, path, body);
export const T = (b: ShareBoard, id: string) => `/api/profiles/${b.slug}/tickets/${id}`;

export async function ticket(b: ShareBoard, title: string, extra: Record<string, unknown> = {}): Promise<string> {
  const r = await b.d.api("POST", `/api/profiles/${b.slug}/tickets`, { title, body: "", ...extra });
  expect([r.status, r.data?.error ?? null]).toEqual([201, null]);
  return r.data.id;
}

/** Later for each ticket: two made in the same millisecond would be listed by their random IDs, not in the order made. */
let lastMade = 0;
/** A task of another ticket, written as the board's own file (only a main ticket's run can make one). `own`: other
 * fields instead, such as a sub-feature's. */
export async function taskOf(b: ShareBoard, parentId: string, title: string, body = "", own: Record<string, unknown> = { tool: true, kind: "work", parentId }): Promise<string> {
  const id = `t_20261225_${crypto.randomUUID().replaceAll("-", "").slice(0, 4)}`;
  lastMade = Math.max(Date.now(), lastMade + 1);
  const at = new Date(lastMade).toISOString();
  const meta = { id, title, status: "backlog", mode: "auto", ...own, order: 1, createdAt: at, updatedAt: at };
  const dir = join(b.d.home, "profiles", b.slug, "tickets", id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "ticket.md"), `---\n${Object.entries(meta).map(([k, v]) => `${k}: ${JSON.stringify(v)}\n`).join("")}---\n${body}`);
  await until(async () => (await b.d.api("GET", T(b, id))).status === 200, 10_000, "the task");
  return id;
}

export interface Link { sid: string; secret: string; link: string }
export function parseLink(link: string): Link {
  const m = /^https:\/\/[^/]+\/t\/([A-Za-z0-9]{10})#([\w-]{43})$/.exec(link)!;
  expect(m).not.toBeNull();
  return { sid: m[1], secret: m[2], link };
}

export async function share(b: ShareBoard, id: string, ask = false): Promise<Link> {
  const r = await user(b, "POST", `${T(b, id)}/share`, { ownerName: "Leo", ask });
  expect([r.status, r.data.error ?? null]).toEqual([201, null]);
  return parseLink(r.data.link);
}

export interface Answer { status: number; text: string; data: any; headers: Record<string, string | string[] | undefined>; bytes: Buffer }

/** One request to the share port, its path sent exactly as given. `headers`: "" drops one of the usual ones. */
export function call(d: Daemon, method: string, path: string, opts: { cookie?: string; body?: unknown; raw?: Uint8Array; headers?: Record<string, string>; host?: string } = {}): Promise<Answer> {
  const host = opts.host ?? SHARE_HOST;
  const headers: Record<string, string> = {
    host, ...(opts.cookie ? { cookie: opts.cookie } : {}), ...(method === "GET" ? {} : { origin: `https://${SHARE_HOST}`, "content-type": "application/json" }), ...opts.headers,
  };
  for (const k of Object.keys(headers)) if (headers[k] === "") delete headers[k];
  const body = opts.raw ?? (method === "GET" ? undefined : JSON.stringify(opts.body ?? {}));
  if (body !== undefined) headers["content-length"] = String(Buffer.byteLength(body as any));
  return new Promise((done, fail) => {
    const q = request({ host: "127.0.0.1", port: d.sharePort, method, path, headers, agent: false, setHost: false }, (r) => {
      const parts: Buffer[] = [];
      r.on("data", (c) => parts.push(c));
      r.on("error", fail);
      r.on("end", () => {
        const bytes = Buffer.concat(parts);
        const text = bytes.toString("utf8");
        let data: any = null;
        try {
          data = JSON.parse(text);
        } catch {}
        done({ status: r.statusCode!, text, data, headers: r.headers, bytes });
      });
    });
    q.on("error", fail);
    q.end(body);
  });
}

/** Bytes on the wire as they are, for requests no client library would send. The whole answer as text. */
export function wire(port: number, lines: string[]): Promise<string> {
  return new Promise((done, fail) => {
    const s = connect(port, "127.0.0.1", () => s.write(`${lines.join("\r\n")}\r\nconnection: close\r\n\r\n`));
    let out = "";
    s.on("data", (c) => (out += c.toString("utf8")));
    s.on("error", fail);
    s.on("close", () => done(out));
  });
}

// The server counts joins per address, so no two colleagues may share one by chance (198.18.0.0/15 is kept for tests).
let addresses = 0;
function ownAddress(): string {
  const n = ++addresses;
  return `198.18.${n >> 8}.${n & 255}`;
}

/** A colleague's browser: keeps its pass, and follows the live stream. */
export class Colleague {
  cookie = "";
  constructor(readonly b: ShareBoard, readonly link: Link, readonly ip = ownAddress()) {}
  get base() {
    return `/api/share/${this.link.sid}`;
  }
  async call(method: string, path: string, body?: unknown, opts: { raw?: Uint8Array; headers?: Record<string, string> } = {}): Promise<Answer> {
    const r = await call(this.b.d, method, path, { cookie: this.cookie, body, ...opts, headers: { "cf-connecting-ip": this.ip, ...opts.headers } });
    const set = [r.headers["set-cookie"] ?? []].flat()[0];
    if (set) this.cookie = set.split(";")[0];
    return r;
  }
  get(path: string) {
    return this.call("GET", path);
  }
  open(secret = this.link.secret) {
    return this.call("POST", `${this.base}/open`, { secret });
  }
  join(name: string, secret = this.link.secret) {
    return this.call("POST", `${this.base}/join`, { secret, name });
  }
  async me() {
    return (await this.get(`${this.base}/me`)).data;
  }
  async says(text: string, extra: Record<string, unknown> = {}) {
    const r = await this.call("POST", `${this.base}/messages`, { text, requestId: crypto.randomUUID(), ...extra });
    return r;
  }
  /** Follows the live stream. `ended`: resolves when the server closes it. */
  async follow(): Promise<{ all: any[]; raw: () => string; ended: Promise<number>; close(): void }> {
    const all: any[] = [];
    let raw = "";
    let over: (at: number) => void;
    const ended = new Promise<number>((r) => (over = r));
    const q = request({ host: "127.0.0.1", port: this.b.d.sharePort, path: `${this.base}/events`, headers: { host: SHARE_HOST, cookie: this.cookie }, agent: false, setHost: false });
    const res = await new Promise<import("node:http").IncomingMessage>((done, fail) => (q.on("response", done), q.on("error", fail), q.end()));
    if (res.statusCode !== 200) throw new Error(`events answered ${res.statusCode}`);
    q.on("error", () => {});
    let buf = "";
    res.setEncoding("utf8");
    res.on("data", (c: string) => {
      raw += c;
      buf += c;
      for (let i; (i = buf.indexOf("\n\n")) >= 0; buf = buf.slice(i + 2))
        for (const line of buf.slice(0, i).split("\n")) if (line.startsWith("data: ")) all.push(JSON.parse(line.slice(6)));
    });
    res.on("error", () => over(Date.now()));
    res.on("close", () => over(Date.now()));
    return { all, raw: () => raw, ended, close: () => q.destroy() };
  }
}

/** Somebody who opened the link and is in (the share lets people in without asking, or the user does). */
export async function comesIn(b: ShareBoard, id: string, link: Link, name: string): Promise<Colleague> {
  const c = new Colleague(b, link);
  const r = await c.join(name);
  expect([r.status, r.data?.error ?? null]).toEqual([201, null]);
  if (r.data.state === "waiting") {
    const v = (await b.d.api("GET", "/api/shares")).status;
    expect(v).toBe(403);
    const one = (await user(b, "GET", `${T(b, id)}/share`)).data.share.joins.find((j: any) => j.name === name);
    expect((await user(b, "POST", `${T(b, id)}/share/joins/${one.id}`, { answer: "let-in", name })).status).toBe(200);
  }
  expect((await c.me()).state).toBe("in");
  return c;
}

export const sharesFile = (b: ShareBoard) => join(b.d.home, "shares.json");
export const readShares = (b: ShareBoard) => JSON.parse(readFileSync(sharesFile(b), "utf8"));
export const logFile = (b: ShareBoard, id: string) => join(b.d.home, "profiles", b.slug, "tickets", id, "share-messages.jsonl");
/** Stops the board, runs `change` on its files, starts it again. */
export async function restart(b: ShareBoard, change: () => void = () => {}) {
  b.d.kill();
  await b.d.exited();
  change();
  await b.d.respawn();
}
