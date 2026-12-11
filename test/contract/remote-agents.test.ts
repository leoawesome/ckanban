// Outside-in contract: remote agents (contracts/api.md "Remote agents"). Keys are made, listed and revoked by the user
// on the board (user-only routes), and a key opens exactly `/mcp` on the Cloudflare gate port, where the board's MCP
// tools answer over Streamable HTTP. Every other path on that port still needs the Cloudflare Access login.
// cloudflare.json is written by the test (no Cloudflare is called). Imports nothing from src/.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Daemon, startDaemon } from "./daemon";
import { asUser } from "./user-browser";

const HOST = "board.contract.example";

function settings() {
  return { enabled: true, stage: "done", teamDomain: "contract-team.cloudflareaccess.com", aud: "aud", allowedEmails: ["owner@example.com"], hostname: HOST, tunnelId: "t1", tunnelName: "ckanban", updatedAt: new Date().toISOString() };
}

let d: Daemon;
let slug: string;
let seq = 0;

/** A request on the gate port's /mcp (or another path) as cloudflared sends it. */
async function mcp(body: unknown, opts: { key?: string; path?: string; method?: string; session?: string; ip?: string; accept?: string; port?: number } = {}) {
  const h: Record<string, string> = { host: HOST, "content-type": "application/json", accept: opts.accept ?? "application/json, text/event-stream", "cf-connecting-ip": opts.ip ?? "198.51.100.1" };
  if (opts.key) h.authorization = `Bearer ${opts.key}`;
  if (opts.session) h["mcp-session-id"] = opts.session;
  const res = await fetch(`http://127.0.0.1:${opts.port ?? d.cfPort}${opts.path ?? "/mcp"}`, { method: opts.method ?? "POST", headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let data: any = null;
  try {
    data = JSON.parse(text);
  } catch {}
  return { status: res.status, text, data, headers: res.headers };
}

const rpc = (method: string, params: unknown = {}) => ({ jsonrpc: "2.0", id: ++seq, method, params });

async function newKey(name: string): Promise<{ id: string; key: string }> {
  const r = await asUser(d.url, "POST", "/api/remote-agents", { name });
  expect(r.status).toBe(201);
  return { id: r.data.agent.id, key: r.data.key };
}

beforeAll(async () => {
  d = await startDaemon({
    env: { CKANBAN_CF_CERTS_URL: "http://127.0.0.1:9/certs" },
    before: ({ home }) => writeFileSync(join(home, "cloudflare.json"), JSON.stringify(settings(), null, 2) + "\n", { mode: 0o600 }),
  });
  const p = await d.api("POST", "/api/profiles", { name: "Remote", path: d.project });
  expect(p.status).toBe(201);
  slug = p.data.slug;
  for (let i = 0; i < 100; i++) {
    if (await fetch(`http://127.0.0.1:${d.cfPort}/`).then(() => true, () => false)) break;
    await Bun.sleep(100);
  }
}, 60_000);

afterAll(async () => {
  await d?.stop();
}, 30_000);

describe("the key routes", () => {
  test("user only: board runs, huddle helpers and other programs are refused", async () => {
    for (const [method, path, body] of [
      ["GET", "/api/remote-agents", undefined],
      ["POST", "/api/remote-agents", { name: "X" }],
      ["DELETE", "/api/remote-agents/ra_000000000000", undefined],
      ["GET", "/api/remote-agents/ra_000000000000/log", undefined],
    ] as const) {
      // A program on this Mac (not a browser), with or without the board's Origin.
      expect([path, (await d.api(method, path, body)).status]).toEqual([path, 403]);
      expect([path, (await d.api(method, path, body, { origin: d.url })).status]).toEqual([path, 403]);
      expect([path, (await d.api(method, path, body, { "x-ckanban-run": `${slug}/t_x` })).status]).toEqual([path, 403]);
      expect([path, (await d.api(method, path, body, { "x-ckanban-huddle-agent": "h/a" })).status]).toEqual([path, 403]);
    }
  });

  test("make, list and revoke; the key is shown once and stored only as a hash", async () => {
    const list0 = await asUser(d.url, "GET", "/api/remote-agents");
    expect(list0.status).toBe(200);
    expect(list0.data.enabled).toBe(true);
    expect(list0.data.address).toBe(`https://${HOST}/mcp`);
    const made = await asUser(d.url, "POST", "/api/remote-agents", { name: " Lister " });
    expect(made.status).toBe(201);
    expect(made.data.agent).toEqual({ id: expect.stringMatching(/^ra_[0-9a-f]{12}$/), name: "Lister", addedAt: expect.any(String), lastUsedAt: null, actions: 0 });
    expect(made.data.key).toMatch(/^ckb_[A-Za-z0-9_-]{43}$/);
    const file = readFileSync(join(d.home, "remote-agents.json"), "utf8");
    expect(file).not.toContain(made.data.key);
    expect(statSync(join(d.home, "remote-agents.json")).mode & 0o777).toBe(0o600);
    const list = await asUser(d.url, "GET", "/api/remote-agents");
    const row = list.data.agents.find((a: any) => a.id === made.data.agent.id);
    expect(row).toEqual(made.data.agent);
    expect(JSON.stringify(list.data)).not.toContain(made.data.key);
    expect((await asUser(d.url, "POST", "/api/remote-agents", { name: "lister" })).status).toBe(409);
    expect((await asUser(d.url, "POST", "/api/remote-agents", { name: "" })).status).toBe(400);
    expect((await asUser(d.url, "DELETE", `/api/remote-agents/${made.data.agent.id}`)).status).toBe(200);
    expect((await asUser(d.url, "DELETE", `/api/remote-agents/${made.data.agent.id}`)).status).toBe(404);
    expect((await asUser(d.url, "GET", "/api/remote-agents")).data.agents.some((a: any) => a.id === made.data.agent.id)).toBe(false);
    // The key never shows up in the daemon's log.
    expect(d.log()).not.toContain(made.data.key);
  });
});

describe("/mcp on the gate port", () => {
  test("no key, a wrong key or a revoked key: 401 with a short body and nothing else", async () => {
    const { id, key } = await newKey("Soon gone");
    expect((await asUser(d.url, "DELETE", `/api/remote-agents/${id}`)).status).toBe(200);
    // Each case from its own address, so the failed-attempt limit (tested below) doesn't step in.
    let n = 10;
    for (const [why, k] of [["no key", undefined], ["wrong key", "ckb_" + "A".repeat(43)], ["not a key", "hello"], ["revoked", key]] as const) {
      const ip = `198.51.100.${n++}`;
      for (const msg of [rpc("tools/list"), rpc("initialize", { protocolVersion: "2025-06-18" })]) {
        const r = await mcp(msg, { key: k, ip });
        expect([why, r.status]).toEqual([why, 401]);
        expect(r.text).toBe("unauthorized\n");
        expect(r.headers.get("x-ckanban-listener")).toBe("cloudflare");
      }
      // Any method and any path under /mcp is refused the same way.
      expect((await mcp(undefined, { key: k, method: "GET", ip })).status).toBe(401);
      expect((await mcp(rpc("tools/list"), { key: k, path: "/mcp/x", ip })).status).toBe(401);
    }
  });

  test("ten failed attempts from one address give 429; another address is unaffected", async () => {
    const { key } = await newKey("Limited");
    for (let i = 0; i < 10; i++) expect((await mcp(rpc("tools/list"), { key: "ckb_wrong", ip: "203.0.113.50" })).status).toBe(401);
    const r = await mcp(rpc("tools/list"), { key: "ckb_wrong", ip: "203.0.113.50" });
    expect(r.status).toBe(429);
    expect(r.headers.get("retry-after")).toBe("600");
    expect((await mcp(rpc("tools/list"), { key, ip: "203.0.113.51" })).status).toBe(200);
  });

  test("initialize, tools/list and a session, as JSON or as one SSE event", async () => {
    const { key } = await newKey("Lister two");
    const init = await mcp(rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "grok", version: "1" } }), { key });
    expect(init.status).toBe(200);
    expect(init.headers.get("content-type")).toContain("application/json");
    expect(init.data.result.protocolVersion).toBe("2025-03-26");
    expect(init.data.result.serverInfo.name).toBe("ckanban");
    const session = init.headers.get("mcp-session-id")!;
    expect(session).toMatch(/^[0-9a-f]{32}$/);
    // A notification: 202, no body.
    const note = await mcp({ jsonrpc: "2.0", method: "notifications/initialized" }, { key, session });
    expect(note.status).toBe(202);
    expect(note.text).toBe("");
    const list = await mcp(rpc("tools/list"), { key, session });
    expect(list.status).toBe(200);
    const names: string[] = list.data.result.tools.map((t: any) => t.name);
    expect(names).toContain("create_ticket");
    expect(names).toContain("list_tickets");
    // Tools that act on this Mac's files or programs directly are left out, and refused if called.
    for (const n of ["backup_file", "send_file", "read_artifact", "publish_artifact", "test_automation_script", "report_bug"]) expect(names).not.toContain(n);
    const refused = await mcp(rpc("tools/call", { name: "backup_file", arguments: { path: "/etc/hosts" } }), { key, session });
    expect(refused.data.result.isError).toBe(true);
    expect(refused.data.result.content[0].text).toContain("isn't available to remote agents");
    // SSE when the client takes only SSE.
    const sse = await mcp(rpc("ping"), { key, session, accept: "text/event-stream" });
    expect(sse.headers.get("content-type")).toContain("text/event-stream");
    expect(sse.text).toMatch(/^event: message\ndata: \{"jsonrpc":"2.0","id":\d+,"result":\{\}\}\n\n$/);
    // GET has nothing to stream; another agent's or an unknown session is 404; DELETE ends the session.
    expect((await mcp(undefined, { key, method: "GET" })).status).toBe(405);
    const other = await newKey("Other");
    expect((await mcp(rpc("ping"), { key: other.key, session })).status).toBe(404);
    expect((await mcp(undefined, { key, session, method: "DELETE" })).status).toBe(204);
    expect((await mcp(rpc("ping"), { key, session })).status).toBe(404);
    // Without a session it is still served.
    expect((await mcp(rpc("ping"), { key })).status).toBe(200);
  });

  test("a key opens /mcp only: other paths still need the Cloudflare login, and this Mac's ports don't serve /mcp", async () => {
    const { key } = await newKey("Narrow");
    const auth = { authorization: `Bearer ${key}`, host: HOST };
    for (const path of ["/api/profiles", "/mcp/../api/profiles", "/mcp/%2e%2e/api/profiles", "/", "/api/remote-agents"]) {
      const r = await fetch(`http://127.0.0.1:${d.cfPort}${path}`, { headers: auth });
      const text = await r.text();
      // The login page (403), or for a spelling that stays under /mcp, the endpoint's 404: never the board.
      expect([path, [403, 404].includes(r.status)]).toEqual([path, true]);
      expect(text).not.toContain(slug);
    }
    // Under /mcp but not /mcp itself: 404, never another route.
    expect((await mcp(rpc("tools/list"), { key, path: "/mcp/api/profiles" })).status).toBe(404);
    // The board's own port and the phone port don't serve /mcp, with or without a key.
    for (const port of [d.port, d.remotePort]) {
      const r = await fetch(`http://127.0.0.1:${port}/mcp`, { method: "POST", headers: { ...auth, host: `127.0.0.1:${port}`, "content-type": "application/json" }, body: JSON.stringify(rpc("tools/list")) });
      expect([port, r.status === 200]).toEqual([port, false]);
      expect(await r.text()).not.toContain("create_ticket");
    }
  });

  test("a ticket made with a key is the agent's, not the user's; the call is logged and counted", async () => {
    const { id, key } = await newKey("Grok Bot");
    const r = await mcp(rpc("tools/call", { name: "create_ticket", arguments: { title: "From Grok", profile: slug } }), { key });
    expect(r.status).toBe(200);
    expect(r.data.result.isError).toBeUndefined();
    const ticket = r.data.result.content[0].text.match(/t_\d{8}_[a-z0-9]+/)[0];
    const comments = await d.api("GET", `/api/profiles/${slug}/tickets/${ticket}/comments?last=50`);
    expect(JSON.stringify(comments.data)).toContain('Created by the remote agent \\"Grok Bot\\"');
    // A comment it leaves says it is the agent's.
    const c = await mcp(rpc("tools/call", { name: "comment_ticket", arguments: { id: ticket, text: "hello", profile: slug } }), { key });
    expect(c.data.result.isError).toBeUndefined();
    const after = await d.api("GET", `/api/profiles/${slug}/tickets/${ticket}/comments?last=50`);
    expect(JSON.stringify(after.data)).toContain('From the remote agent \\"Grok Bot\\": hello');
    // Logged (on the blocking pool: wait a moment) and counted.
    let page: any = null;
    for (let i = 0; i < 50; i++) {
      page = (await asUser(d.url, "GET", `/api/remote-agents/${id}/log`)).data;
      if (page?.entries?.length === 2) break;
      await Bun.sleep(100);
    }
    expect(page.entries.map((e: any) => [e.tool, e.ticket, e.profile])).toEqual([
      ["comment_ticket", ticket, slug],
      ["create_ticket", ticket, slug],
    ]);
    expect(page.next).toBeNull();
    expect(existsSync(join(d.home, "remote-agents", `${id}.jsonl`))).toBe(true);
    const row = (await asUser(d.url, "GET", "/api/remote-agents")).data.agents.find((a: any) => a.id === id);
    expect(row.actions).toBe(2);
    expect(typeof row.lastUsedAt).toBe("string");
  });

  test("revoking a key cuts its open session at once", async () => {
    const { id, key } = await newKey("Cut");
    const init = await mcp(rpc("initialize", { protocolVersion: "2025-06-18" }), { key });
    const session = init.headers.get("mcp-session-id")!;
    expect((await mcp(rpc("tools/list"), { key, session })).status).toBe(200);
    expect((await asUser(d.url, "DELETE", `/api/remote-agents/${id}`)).status).toBe(200);
    expect((await mcp(rpc("tools/list"), { key, session })).status).toBe(401);
    expect((await mcp(rpc("tools/list"), { key })).status).toBe(401);
    expect(existsSync(join(d.home, "remote-agents", `${id}.jsonl`))).toBe(false);
  });
});
