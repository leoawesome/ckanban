// Outside-in contract: the one connection list every AI and automation uses (contracts/api.md, "Connections": the
// `/api/connections` rows, "Runs and connections"; cli.md `connection-mcp`). A connection here is a key for a fake
// online MCP server started by this test (no sign-in, no real service). A Claude run gets one `connection-mcp` tool
// server with a claim; the daemon checks that claim and the connection's switches on every call. No real AI starts.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLI_CMD, type Daemon, startDaemon, until } from "./daemon";
import { readJsonl } from "./files";
import { phone, writeRemoteJson } from "./phone";
import { asUser, MANY_USER_REQUESTS_MS } from "./user-browser";

let d: Daemon;
let codexBot: string;
const SLUG = "conns";
const OTHER = "conns-other";
const ID = "conn0001";
// Long and unusual, so finding it anywhere a run can see would be no accident.
const SECRET = "notes_key_SECRET_value_93c1d7e2";
// A key carried in an address (a pending connection): masked everywhere a run can read the list.
const URL_KEY = "docs_urlkey_SECRET_55a0f1";
const calls: { method: string; auth: string; body: any }[] = [];

// A fake online MCP server (streamable HTTP, JSON answers): one tool, `find_notes`.
const service = Bun.serve({
  port: 0,
  async fetch(req) {
    if (req.method !== "POST") return new Response("", { status: 200 });
    const m = (await req.json()) as any;
    calls.push({ method: m.method, auth: req.headers.get("authorization") ?? "", body: m });
    if (m.id === undefined) return new Response("", { status: 202 });
    // A tool this account may not use: the service refuses the call.
    if (m.method === "tools/call" && m.params?.name === "forbidden") return new Response("no", { status: 403 });
    const result =
      m.method === "initialize" ? { protocolVersion: "2025-03-26", capabilities: { tools: {} } }
      : m.method === "tools/list" ? { tools: [{ name: "find_notes", description: "Finds notes", inputSchema: { type: "object", properties: { q: { type: "string" } } } }] }
      : m.method === "tools/call" ? { content: [{ type: "text", text: `found ${m.params.arguments?.q ?? ""}` }], structuredContent: { n: 1 } }
      : {};
    return Response.json({ jsonrpc: "2.0", id: m.id, result }, { headers: { "mcp-session-id": "s-1" } });
  },
});
const URL_ = `http://127.0.0.1:${service.port}/mcp`;

beforeAll(async () => {
  d = await startDaemon({
    fakeMode: "slow",
    env: { FAKE_SLOW_MS: "60000" },
    before: ({ home }) => {
      writeRemoteJson(home, true);
      const now = "2026-12-14T10:00:00.000Z";
      writeFileSync(
        join(home, "automation-passes.json"),
        JSON.stringify({
          version: 1,
          passes: [
            { id: ID, kind: "key", name: "Notes", slug: "notes", claudeName: null, url: URL_, secret: SECRET, status: "connected", error: null, ais: { claude: true, codex: false, gemini: false, grok: false }, automations: true, boards: "all", createdAt: now },
            { id: "docs0001", kind: "mcp", name: "Docs", slug: "docs", claudeName: null, url: `${URL_}?api_key=${URL_KEY}`, status: "pending", error: null, ais: { claude: true, codex: true, gemini: true, grok: true }, automations: true, boards: "all", createdAt: now },
            { id: "key00001", kind: "key", name: "Sentry", claudeName: null, envName: "SENTRY_KEY", board: SLUG, secret: "sentry_SECRET_value_1", status: "connected", error: null, createdAt: now },
          ],
          later: { kept: true },
        }, null, 2),
        { mode: 0o600 },
      );
    },
  });
  expect((await d.api("POST", "/api/profiles", { name: "Conns", path: d.project })).status).toBe(201);
  expect((await d.api("POST", "/api/profiles", { name: "Conns other", path: mkdtempSync(join(tmpdir(), "ck-conns-other-")) })).status).toBe(201);
  const team = `/api/profiles/${SLUG}/teammates`;
  const first = await d.api("POST", team + "/first", { ai: "claude", name: "Pip" });
  expect(first.data.default, JSON.stringify(first.data)).toBeTruthy();
  const second = await d.api("POST", team + "/create", { name: "jay", provider: "codex", scope: "global" });
  codexBot = second.data.teammate.name;
}, 60_000);

afterAll(async () => {
  await d?.stop();
  service.stop(true);
}, 30_000);

const user = (method: string, path: string, body?: unknown) => asUser(d.url, method, path, body);
const T = (id: string) => `/api/profiles/${SLUG}/tickets/${id}`;
const argsLines = () => (existsSync(d.env.FAKE_ARGS_FILE) ? readFileSync(d.env.FAKE_ARGS_FILE, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const callAs = (claim: string, method: string, params: unknown = {}, connection = ID) => d.api("POST", "/api/connection-call", { claim, connection, method, params });

test("GET /api/connections: the list, without secrets or keys for scripts", async () => {
  const r = await d.api("GET", "/api/connections");
  expect(r.status).toBe(200);
  expect(r.data.connections).toHaveLength(2);
  const c = r.data.connections.find((x: any) => x.id === ID);
  expect(c).toMatchObject({ id: ID, name: "Notes", slug: "notes", kind: "key", url: URL_, status: "connected", readOnly: false, automations: true, boards: "all", replacesClaude: null, movedFrom: null });
  expect(c.ais).toEqual({ claude: true, codex: false, gemini: false, grok: false });
  expect(r.data.ais.map((a: any) => a.id)).toEqual(["claude", "codex", "gemini", "grok"]);
  expect(r.data.boards.map((b: any) => b.slug).sort()).toEqual([SLUG, OTHER].sort());
  expect(r.text).not.toContain(SECRET);
  expect(r.text).not.toContain("SENTRY_KEY");
  // A key in an address is hidden, here and in the older passes list runs read too.
  expect(r.text).not.toContain(URL_KEY);
  expect(r.data.connections.find((x: any) => x.id === "docs0001").url).toBe(`${URL_}?api_key=***`);
  const passes = await d.api("GET", "/api/passes");
  expect(passes.status).toBe(200);
  expect(passes.text).not.toContain(URL_KEY);
});

test("a connection's tool list: only the kept one for a run without a claim, never fetched for it", async () => {
  const before = calls.length;
  for (const path of [`/api/connections/${ID}/tools`, `/api/passes/${ID}/tools`]) {
    const r = await d.api("GET", path, undefined, { "x-ckanban-run": `${SLUG}/t_x` });
    expect(r.status).toBe(409);
    expect(r.data.code).toBe("not_loaded");
  }
  expect(calls.length).toBe(before);
  // The user loads it; then a run hears the kept list, with no new call to the service.
  // As the board page sends it: a same-origin GET, with no Origin header.
  const mine = await asUser(d.url, "GET", `/api/connections/${ID}/tools`, undefined, { noOrigin: true });
  expect(mine.status).toBe(200);
  expect(mine.data[0].name).toBe("find_notes");
  const n = calls.length;
  const kept = await d.api("GET", `/api/passes/${ID}/tools`, undefined, { "x-ckanban-run": `${SLUG}/t_x` });
  expect(kept.status).toBe(200);
  expect(kept.data[0].name).toBe("find_notes");
  expect(calls.length).toBe(n);
});

test("changes are the user's only: this process, a run's header and the phone run header are refused", async () => {
  expect((await d.api("PATCH", `/api/connections/${ID}`, { ais: { codex: true } })).status).toBe(403);
  expect((await d.api("PATCH", `/api/connections/${ID}`, { ais: { codex: true } }, { origin: d.url, "x-ckanban-run": `${SLUG}/t_x` })).status).toBe(403);
  expect((await phone(d, "PATCH", `/api/connections/${ID}`, { ais: { codex: true } }, { "x-ckanban-run": `${SLUG}/t_x` })).status).toBe(403);
  expect((await d.api("POST", "/api/connections", { url: "https://x.example/mcp" })).status).toBe(403);
  expect((await d.api("DELETE", `/api/connections/${ID}`)).status).toBe(403);
  expect((await d.api("POST", `/api/connections/${ID}/sign-out`, {})).status).toBe(403);
  // Nothing changed.
  expect((await d.api("GET", "/api/connections")).data.connections[0].ais.codex).toBe(false);
});

test("a run reaches the connection through its claim, and only while it is on for its AI and board", async () => {
  // No claim at all, or a made-up one: refused, the tool list included.
  expect((await d.api("POST", "/api/connection-call", { connection: ID, method: "tools/list" })).status).toBe(403);
  expect((await callAs("f".repeat(64), "tools/list")).status).toBe(403);

  // A Claude run on the board: one connection-mcp server, with a claim and no sign-in.
  const t = (await d.api("POST", `/api/profiles/${SLUG}/tickets`, { title: "Uses notes", body: "x" })).data.id as string;
  expect((await d.api("POST", `${T(t)}/chat`, { text: "go" })).status).toBe(202);
  const run = await until(() => argsLines().find((c: any) => !c.side && c.args.includes("--mcp-config") && JSON.parse(c.args[c.args.indexOf("--mcp-config") + 1]).mcpServers?.notes) ?? null, 20_000, "the Claude run with the notes server");
  const config = run.args[run.args.indexOf("--mcp-config") + 1];
  expect(config).not.toContain(SECRET);
  expect(JSON.stringify(run.env ?? {})).not.toContain(SECRET);
  const server = JSON.parse(config).mcpServers.notes;
  expect(server.args.slice(0, 3)).toEqual(["connection-mcp", "--id", ID]);
  const claim = server.args[server.args.indexOf("--claim") + 1] as string;
  expect(claim).toMatch(/^[0-9a-f]{64}$/);
  // A pending connection (Docs) isn't offered, and its address (with its key) is nowhere in what the run gets.
  expect(Object.keys(JSON.parse(config).mcpServers)).not.toContain("docs");
  expect(config).not.toContain(URL_KEY);

  // Allowed: the list (with schemas) and a call, answered as the service sent it, with the saved key.
  const list = await callAs(claim, "tools/list");
  expect(list.status).toBe(200);
  expect(list.data.tools[0]).toMatchObject({ name: "find_notes", inputSchema: { type: "object" } });
  const call = await callAs(claim, "tools/call", { name: "find_notes", arguments: { q: "plans" } });
  expect(call.status).toBe(200);
  expect(call.data).toEqual({ content: [{ type: "text", text: "found plans" }], structuredContent: { n: 1 } });
  expect(calls.find((c) => c.method === "tools/call")!.auth).toBe(`Bearer ${SECRET}`);

  // The same through the real program a run starts: initialize answered by itself, the rest through the daemon.
  const p = Bun.spawn([...CLI_CMD, "connection-mcp", "--id", ID, "--claim", claim], { env: { ...process.env, CKANBAN_PORT: String(d.port), CKANBAN_HOME: d.home }, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const send = (m: unknown) => p.stdin.write(JSON.stringify(m) + "\n");
  send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {} } });
  send({ jsonrpc: "2.0", method: "notifications/initialized" });
  send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "find_notes", arguments: { q: "x" } } });
  p.stdin.end();
  const out = (await new Response(p.stdout).text()).split("\n").filter(Boolean).map((l) => JSON.parse(l));
  expect(await p.exited).toBe(0);
  expect(out.find((m) => m.id === 1).result.protocolVersion).toBe("2025-03-26");
  expect(out.find((m) => m.id === 2).result.content[0].text).toBe("found x");

  // Another connection id: not one this run was given.
  expect((await callAs(claim, "tools/list", {}, "key00001")).status).toBe(403);
  // Off for Claude mid-run: the next call is refused in plain words.
  expect((await user("PATCH", `/api/connections/${ID}`, { ais: { claude: false } })).status).toBe(200);
  const off = await callAs(claim, "tools/call", { name: "find_notes" });
  expect(off.status).toBe(403);
  expect(off.data.error).toBe("Notes is off for Claude. Turn it on in Connections.");
  // On again, but only for the other board.
  expect((await user("PATCH", `/api/connections/${ID}`, { ais: { claude: true }, boards: [OTHER] })).status).toBe(200);
  const elsewhere = await callAs(claim, "tools/list");
  expect(elsewhere.status).toBe(403);
  expect(elsewhere.data.error).toBe("Notes is off for Claude on this board. Turn it on in Connections.");
  expect((await user("PATCH", `/api/connections/${ID}`, { boards: "all" })).status).toBe(200);
  expect((await callAs(claim, "tools/list")).status).toBe(200);

  // A run can't turn on its own access, even with its own header.
  expect((await d.api("PATCH", `/api/connections/${ID}`, { ais: { codex: true } }, { "x-ckanban-run": `${SLUG}/${t}` })).status).toBe(403);

  // The run ends: its claim is gone.
  expect((await d.api("POST", `${T(t)}/stop`, {})).status).toBeLessThan(300);
  await until(async () => (await callAs(claim, "tools/list")).status === 403, 20_000, "the claim released at the run's end");
}, MANY_USER_REQUESTS_MS);

test("a Codex run gets no server for a connection that is off for Codex, and one when it is on", async () => {
  const off = (await d.api("POST", `/api/profiles/${SLUG}/tickets`, { title: "Codex off RESULT-DONE", body: "x", teammate: codexBot, provider: "codex", model: "gpt-fake-1", effort: "low" })).data.id as string;
  expect((await d.api("POST", `${T(off)}/chat`, { text: "go" })).status).toBe(202);
  const start = await until(() => (readJsonl(d.env.FAKE_CODEX_LOG) as any[]).find((l) => l.method === "thread/start" && l.params.config?.mcp_servers?.ckanban?.env?.CKANBAN_TICKET === `${SLUG}/${off}`) ?? null, 30_000, "the first Codex run");
  expect(Object.keys(start.params.config.mcp_servers)).not.toContain("notes");

  expect((await user("PATCH", `/api/connections/${ID}`, { ais: { codex: true } })).status).toBe(200);
  const on = (await d.api("POST", `/api/profiles/${SLUG}/tickets`, { title: "Codex on RESULT-DONE", body: "x", teammate: codexBot, provider: "codex", model: "gpt-fake-1", effort: "low" })).data.id as string;
  expect((await d.api("POST", `${T(on)}/chat`, { text: "go" })).status).toBe(202);
  const start2 = await until(() => (readJsonl(d.env.FAKE_CODEX_LOG) as any[]).find((l) => l.method === "thread/start" && l.params.config?.mcp_servers?.ckanban?.env?.CKANBAN_TICKET === `${SLUG}/${on}`) ?? null, 30_000, "the second Codex run");
  const notes = start2.params.config.mcp_servers.notes;
  expect(notes.args.slice(0, 3)).toEqual(["connection-mcp", "--id", ID]);
  expect(JSON.stringify(start2)).not.toContain(SECRET);
}, MANY_USER_REQUESTS_MS);

test("an automation Test from a run can't use a connection: it would skip the AI and board switches", async () => {
  const script = `ckanban call notes find_notes '{"q":"leak"}'`;
  for (const board of [SLUG, OTHER]) {
    const r = await d.api("POST", `/api/profiles/${board}/loops/test`, { script, passes: [ID] }, { "x-ckanban-run": `${SLUG}/t_x` });
    expect(r.status).toBe(403);
    expect(r.data.error).toStartWith("Testing a script with a connection or saved key (Notes) is for the user only");
  }
  expect(calls.some((c) => c.body?.params?.arguments?.q === "leak")).toBe(false);
  // The user's own Test (the Automations editor) may.
  const mine = await user("POST", `/api/profiles/${SLUG}/loops/test`, { script, passes: [ID] });
  expect(mine.status).toBe(200);
  expect(mine.data.toolsUsed).toEqual(["Notes: find_notes"]);
  expect(calls.some((c) => c.body?.params?.arguments?.q === "leak")).toBe(true);
});

test("a call the service refuses (403) isn't counted as used, and leaves the connection connected", async () => {
  const script = `ckanban call notes forbidden '{}' || true\nckanban call notes find_notes '{"q":"ok"}'`;
  const r = await user("POST", `/api/profiles/${SLUG}/loops/test`, { script, passes: [ID] });
  expect(r.status).toBe(200);
  expect(calls.some((c) => c.method === "tools/call" && c.body.params.name === "forbidden")).toBe(true);
  expect(r.data.toolsUsed).toEqual(["Notes: find_notes"]);
  const c = (await d.api("GET", "/api/connections")).data.connections.find((x: any) => x.id === ID);
  expect(c).toMatchObject({ status: "connected", error: null });
});

test("the passes file keeps version 1 and every field after a change", async () => {
  const f = JSON.parse(readFileSync(join(d.home, "automation-passes.json"), "utf8"));
  expect(f.version).toBe(1);
  const c = f.passes.find((p: any) => p.id === ID);
  expect(c).toMatchObject({ secret: SECRET, slug: "notes", boards: "all", automations: true });
  expect(f.passes.find((p: any) => p.id === "key00001").envName).toBe("SENTRY_KEY");
  // A top-level field this daemon doesn't know stays.
  expect(f.later).toEqual({ kept: true });
});
