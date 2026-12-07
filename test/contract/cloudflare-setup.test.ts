// Outside-in contract: setting up phone access through Cloudflare (contracts/api.md "Phone access through Cloudflare",
// contracts/cli.md `ckanban remote cloudflare`). Cloudflare's API is a fake server here (CKANBAN_CF_API, a test-only
// setting) and cloudflared a stub script (CKANBAN_CLOUDFLARED) that notes how it was started; the real account is never
// called. Changes are the user's only, so they go through `asUser` (user-browser.ts). Imports nothing from src/.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLI_CMD, type Daemon, startDaemon, until } from "./daemon";
import { asUser } from "./user-browser";

const KEY = "contract-key-0123456789abcdefXYZ";
const HOST = "leo.contract.dev";
const TEAM = "contract-team.cloudflareaccess.com";

// --- A fake Cloudflare: zones, the Zero Trust team, tunnels, DNS records, policies and Access apps. ---
const cf = {
  tunnels: new Map<string, { name: string; deleted: boolean; config?: unknown }>(),
  records: [] as { id: string; name: string; type: string; content: string }[],
  policies: new Map<string, any>(),
  apps: new Map<string, any>(),
  auths: new Set<string>(),
  next: 0,
};
const ok = (result: unknown) => Response.json({ success: true, errors: [], result });
const no = (status: number, message: string) => Response.json({ success: false, errors: [{ code: 1, message }], result: null }, { status });

const api = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const u = new URL(req.url);
    const auth = req.headers.get("authorization") ?? "";
    cf.auths.add(auth);
    if (u.pathname === "/certs") return Response.json({ keys: [] });
    if (auth !== `Bearer ${KEY}`) return no(401, "Invalid API Token");
    const p = u.pathname.replace(/^\/client\/v4/, "").split("/").filter(Boolean);
    const body: any = req.method === "GET" || req.method === "DELETE" ? null : await req.json();
    const m = req.method;
    const id = () => `id${++cf.next}`;
    if (m === "GET" && p.join("/") === "user/tokens/verify") return ok({ id: "t", status: "active" });
    if (m === "GET" && p[0] === "zones" && p.length === 1)
      return ok(u.searchParams.get("name") === "contract.dev" ? [{ id: "z1", name: "contract.dev", status: "active", account: { id: "acc" } }] : []);
    if (m === "GET" && p[2] === "access" && p[3] === "organizations") return ok({ auth_domain: TEAM });
    if (p[2] === "cfd_tunnel") {
      const t = p[3] ? cf.tunnels.get(p[3]) : undefined;
      if (m === "GET" && p.length === 3) return ok([...cf.tunnels].filter(([, v]) => !v.deleted && v.name === u.searchParams.get("name")).map(([k, v]) => ({ id: k, name: v.name })));
      if (m === "POST" && p.length === 3) {
        const k = id();
        cf.tunnels.set(k, { name: body.name, deleted: false });
        return ok({ id: k, name: body.name });
      }
      if (!t) return no(404, "tunnel not found");
      if (m === "GET" && p.length === 4) return ok({ id: p[3], status: t.deleted ? "inactive" : "healthy" });
      if (m === "PUT" && p[4] === "configurations") return (t.config = body), ok({});
      if (m === "GET" && p[4] === "token") return ok(`tunnel-token-${p[3]}`);
      if (m === "DELETE" && p[4] === "connections") return ok(null);
      if (m === "DELETE" && p.length === 4) return (t.deleted = true), ok({});
    }
    if (p[0] === "zones" && p[2] === "dns_records") {
      if (m === "GET") return ok(cf.records.filter((r) => r.name === u.searchParams.get("name")));
      if (m === "POST") {
        const r = { id: id(), name: body.name, type: body.type, content: body.content };
        cf.records.push(r);
        return ok(r);
      }
      if (m === "DELETE") return (cf.records = cf.records.filter((r) => r.id !== p[3])), ok({ id: p[3] });
    }
    if (p[2] === "access" && p[3] === "policies") {
      if (m === "POST") {
        const k = id();
        cf.policies.set(k, body);
        return ok({ id: k });
      }
      if (!cf.policies.has(p[4]!)) return no(404, "not found");
      if (m === "PUT") return cf.policies.set(p[4]!, body), ok({ id: p[4] });
      if (m === "DELETE") return cf.policies.delete(p[4]!), ok({});
    }
    if (p[2] === "access" && p[3] === "apps") {
      if (m === "POST") {
        const k = id();
        cf.apps.set(k, body);
        return ok({ id: k, aud: `aud-${k}` });
      }
      if (!cf.apps.has(p[4]!)) return no(404, "not found");
      if (m === "PUT") return cf.apps.set(p[4]!, body), ok({ id: p[4], aud: `aud-${p[4]}` });
      if (m === "DELETE") return cf.apps.delete(p[4]!), ok({});
    }
    return no(400, `fake Cloudflare doesn't know ${m} ${u.pathname}`);
  },
});

let d: Daemon;
// The stub is written only once the first setup has stopped at the cloudflared step (it isn't "installed" before).
const stubDir = mkdtempSync(join(tmpdir(), "ck-contract-cloudflared-"));
const STUB = join(stubDir, "cloudflared");
const STARTED = join(stubDir, "started.txt");

beforeAll(async () => {
  d = await startDaemon({
    env: {
      CKANBAN_CF_API: `http://127.0.0.1:${api.port}/client/v4`,
      CKANBAN_CF_CERTS_URL: `http://127.0.0.1:${api.port}/certs`,
      CKANBAN_CLOUDFLARED: STUB,
    },
  });
}, 60_000);

afterAll(async () => {
  await d?.stop();
  api.stop(true);
  rmSync(stubDir, { recursive: true, force: true });
}, 30_000);

const status = async () => (await d.api("GET", "/api/remote/cloudflare")).data;

test("never set up: the status says off, every step to do, no key, and the pre-filled key page", async () => {
  const st = await status();
  expect(st).toMatchObject({ enabled: false, ready: false, stage: null, working: false, hostname: null, url: null, allowedEmails: [], keySaved: false, error: null, gatePort: d.cfPort, connector: "stopped", connected: null });
  expect(st.keyUrl).toBe(
    "https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=%5B%7B%22key%22%3A%22access%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22access_acct%22%2C%22type%22%3A%22read%22%7D%2C%7B%22key%22%3A%22argotunnel%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22dns%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22zone%22%2C%22type%22%3A%22read%22%7D%5D&accountId=*&zoneId=all&name=ckanban-phone-access",
  );
  expect(st.stages.map((s: any) => `${s.id}:${s.state}`)).toEqual(["key:needsYou", "domain:todo", "zeroTrust:todo", "cloudflared:todo", "tunnel:todo", "address:todo", "login:todo", "connector:todo"]);
});

test("changes are the user's only: a board run, another program and the phone ports are refused before anything is saved", async () => {
  const run = await d.api("POST", "/api/remote/cloudflare/key", { key: KEY }, { "x-ckanban-run": "x/t_1" });
  expect(run.status).toBe(403);
  const program = await d.api("POST", "/api/remote/cloudflare/setup", { hostname: HOST, emails: ["a@b.cd"] });
  expect(program.status).toBe(403);
  for (const port of [d.remotePort, d.cfPort]) {
    const r = await fetch(`http://127.0.0.1:${port}/api/remote/cloudflare/off`, { method: "POST", headers: { "content-type": "application/json", origin: `http://127.0.0.1:${port}` }, body: "{}" }).catch(() => null);
    expect(r === null || r.status === 403).toBe(true);
  }
  expect(existsSync(join(d.home, "cloudflare-key.json"))).toBe(false);
  expect(existsSync(join(d.home, "cloudflare.json"))).toBe(false);
  expect(cf.auths.size).toBe(0);
});

test("a key Cloudflare refuses isn't saved; a good one is saved 0600 and never sent back", async () => {
  const bad = await asUser(d.url, "POST", "/api/remote/cloudflare/key", { key: "wrong-key-0123456789abcdefXYZ" });
  expect(bad.status).toBe(400);
  expect(bad.data.error).toContain("Cloudflare didn't accept this key");
  const good = await asUser(d.url, "POST", "/api/remote/cloudflare/key", { key: KEY });
  expect(good.status).toBe(200);
  expect(good.data.keySaved).toBe(true);
  expect(good.text).not.toContain(KEY);
  expect(statSync(join(d.home, "cloudflare-key.json")).mode & 0o777).toBe(0o600);
});

test("setup runs every step in the background, then the gate port and the connector start", async () => {
  const bad = await asUser(d.url, "POST", "/api/remote/cloudflare/setup", { hostname: "no dots", emails: ["a@b.cd"] });
  expect(bad.status).toBe(400);
  const r = await asUser(d.url, "POST", "/api/remote/cloudflare/setup", { hostname: `https://${HOST}/`, emails: ["Owner@Example.com"] });
  expect(r.status).toBe(202);
  expect(r.data.hostname).toBe(HOST);
  // cloudflared isn't there yet: the setup stops at that step with a plain message.
  const stopped = await until(async () => {
    const st = await status();
    return !st.working && st.stage === "cloudflared" ? st : null;
  });
  expect(stopped.error).toBeTruthy();
  expect(stopped.stages[3].state).toBe("failed");
});

test("the CLI resumes the stopped setup, the daemon runs the connector with the token in a file, and off undoes it", async () => {
  // cloudflared is "installed" now: it notes its arguments, the token in its environment (none) and its token file.
  writeFileSync(STUB, `#!/bin/sh\necho "args=$* env=$TUNNEL_TOKEN file=$(cat "$TUNNEL_TOKEN_FILE")" > "${STARTED}"\nexec sleep 120\n`);
  chmodSync(STUB, 0o755);
  const env = d.env;
  const cli = async (args: string[], stdin?: string, extra: Record<string, string> = {}) => {
    const p = Bun.spawn([...CLI_CMD, ...args], { env: { ...env, ...extra }, cwd: d.project, stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin), stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { stdout, stderr, code };
  };
  // The key is never an argument.
  const arg = await cli(["remote", "cloudflare", "key", KEY]);
  expect(arg.code).toBe(1);
  const key = await cli(["remote", "cloudflare", "key"], `${KEY}\n`);
  expect(key.code).toBe(0);
  expect(key.stdout).toContain("Key checked with Cloudflare and saved on this Mac.");
  const setup = await cli(["remote", "cloudflare", "setup", "--host", HOST, "--email", "owner@example.com"]);
  expect(setup.stderr).toBe("");
  expect(setup.code).toBe(0);
  expect(setup.stdout).toContain("Set up.");
  const s = JSON.parse(readFileSync(join(d.home, "cloudflare.json"), "utf8"));
  expect(s).toMatchObject({ enabled: true, stage: "done", teamDomain: TEAM, hostname: HOST, allowedEmails: ["owner@example.com"], accountId: "acc", zoneId: "z1", zoneName: "contract.dev" });
  expect(s.aud).toBe(`aud-${s.appId}`);
  expect(cf.tunnels.get(s.tunnelId)!.config).toEqual({ config: { ingress: [{ hostname: HOST, service: `http://127.0.0.1:${d.cfPort}` }, { service: "http_status:404" }] } });
  expect(cf.records).toEqual([{ id: s.dnsRecordId, name: HOST, type: "CNAME", content: `${s.tunnelId}.cfargotunnel.com` }]);
  // The daemon notices within seconds: gate port open, connector running with the token from a 0600 file only.
  const started = STARTED;
  await until(() => existsSync(started) && readFileSync(started, "utf8").includes("file="), 20_000, "connector start");
  expect(readFileSync(started, "utf8").trim()).toBe(`args=tunnel --no-autoupdate run env= file=tunnel-token-${s.tunnelId}`);
  const on = await until(async () => {
    const st = await status();
    return st.enabled && st.gate && st.connector === "running" ? st : null;
  }, 20_000, "gate and connector");
  expect(on).toMatchObject({ url: `https://${HOST}`, connected: true, tunnel: "healthy", error: null });
  expect(on.stages.every((x: any) => x.state === "done")).toBe(true);
  const shown = await cli(["remote", "cloudflare", "status"]);
  expect(shown.stdout).toContain(`Phone access through Cloudflare is on: https://${HOST}`);
  expect(shown.stdout).toContain("Connector: connected");

  // A board run can't change phone access from the terminal; it can still read the status.
  const run = { CKANBAN_TICKET: "kanban/t_contract" };
  for (const args of [["emails", "--email", "someone@else.example"], ["setup", "--host", HOST, "--email", "a@b.cd"], ["key"]]) {
    const r = await cli(["remote", "cloudflare", ...args], `${KEY}\n`, run);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("disabled inside a board run");
  }
  expect(JSON.parse(readFileSync(join(d.home, "cloudflare.json"), "utf8")).allowedEmails).toEqual(["owner@example.com"]);
  expect((await cli(["remote", "cloudflare", "status"], undefined, run)).code).toBe(0);
  // The tunnel's port comes from the running board: with no board answering, setup refuses.
  const noBoard = await cli(["remote", "cloudflare", "setup", "--host", HOST, "--email", "a@b.cd"], undefined, { CKANBAN_PORT: "9" });
  expect(noBoard.code).toBe(1);
  expect(noBoard.stderr).toContain("The board isn't answering");

  // Emails change the Cloudflare rule too.
  const emails = await asUser(d.url, "POST", "/api/remote/cloudflare/emails", { emails: ["new@example.com"] });
  expect(emails.status).toBe(200);
  expect(cf.policies.get(s.policyId).include).toEqual([{ email: { email: "new@example.com" } }]);

  const off = await asUser(d.url, "POST", "/api/remote/cloudflare/off", {});
  expect(off.status).toBe(200);
  expect(off.data).toMatchObject({ enabled: false, stage: null, keySaved: true, connector: "stopped" });
  expect(off.data.warning).toBeUndefined();
  expect(cf.records).toEqual([]);
  expect(cf.apps.size + cf.policies.size).toBe(0);
  expect(cf.tunnels.get(s.tunnelId)!.deleted).toBe(true);
  expect(existsSync(join(d.home, "cloudflare-tunnel.json"))).toBe(false);
  await until(async () => !(await status()).gate, 10_000, "gate closed");

  // The key and the tunnel token never reach the daemon's log.
  expect(d.log()).not.toContain(KEY);
  expect(d.log()).not.toContain("tunnel-token-");
  const forget = await asUser(d.url, "DELETE", "/api/remote/cloudflare/key");
  expect(forget.data.keySaved).toBe(false);
}, 60_000);
