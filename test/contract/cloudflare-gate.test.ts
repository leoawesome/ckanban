// Outside-in contract: the Cloudflare gate port (CKANBAN_CF_PORT, contracts/api.md "Cloudflare gate port"). Only
// `cloudflared` points at it on a real Mac; nothing on it reaches the board without a valid Cloudflare Access login
// token for an allowed email. The team's keys come from a fake certs server in this test (CKANBAN_CF_CERTS_URL, a
// test-only setting), signed with an RSA key made here. cloudflare.json (contracts/data-files.md) is written by the
// test. Imports nothing from src/.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon, startDaemon, until } from "./daemon";
import { startAgentDaemon } from "./huddle-bots";

const TEAM = "contract-team.cloudflareaccess.com";
const AUD = "contract-aud-tag";
const HOST = "board.contract.example";
const EMAIL = "owner@example.com";

const b64 = (b: Uint8Array | string) => Buffer.from(b).toString("base64url");

const pair = (await crypto.subtle.generateKey(
  { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
  true,
  ["sign", "verify"],
)) as CryptoKeyPair;
const other = (await crypto.subtle.generateKey(
  { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
  true,
  ["sign", "verify"],
)) as CryptoKeyPair;
const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);

let certHits = 0;
const certs = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch() {
    certHits++;
    return Response.json({ keys: [{ kid: "k1", kty: "RSA", alg: "RS256", use: "sig", n: jwk.n, e: jwk.e }], public_cert: {}, public_certs: [] });
  },
});

async function sign(claims: Record<string, unknown>, header: Record<string, unknown> = { alg: "RS256", kid: "k1", typ: "JWT" }, key = pair.privateKey): Promise<string> {
  const input = `${b64(JSON.stringify(header))}.${b64(JSON.stringify(claims))}`;
  const sig = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(input)));
  return `${input}.${b64(sig)}`;
}

function claims(extra: Record<string, unknown> = {}): Record<string, unknown> {
  const now = Math.floor(Date.now() / 1000);
  return { iss: `https://${TEAM}`, aud: [AUD], email: EMAIL, exp: now + 3600, iat: now - 5, nbf: now - 5, type: "app", ...extra };
}

function settings(extra: Record<string, unknown> = {}) {
  return { enabled: true, stage: "done", teamDomain: TEAM, aud: AUD, allowedEmails: [EMAIL], hostname: HOST, tunnelId: "t1", tunnelName: "ckanban", updatedAt: new Date().toISOString(), ...extra };
}

function writeSettings(home: string, s: Record<string, unknown>) {
  writeFileSync(join(home, "cloudflare.json"), JSON.stringify(s, null, 2) + "\n", { mode: 0o600 });
}

/** A request on the gate port as cloudflared sends it: the board's address as Host. */
async function gate(d: Daemon, path: string, headers: Record<string, string> = {}, method = "GET", body?: unknown) {
  const h: Record<string, string> = { host: HOST, ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers };
  for (const k of Object.keys(h)) if (h[k] === "") delete h[k];
  const res = await fetch(`http://127.0.0.1:${d.cfPort}${path}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, text: await res.text(), headers: res.headers };
}

afterAll(() => certs.stop(true));

describe("ready settings", () => {
  let d: Daemon;
  beforeAll(async () => {
    d = await startDaemon({
      env: { CKANBAN_CF_CERTS_URL: `http://127.0.0.1:${certs.port}/certs` },
      before: ({ home }) => writeSettings(home, settings()),
    });
  }, 60_000);
  afterAll(async () => {
    await d?.stop();
  }, 30_000);

  test("no token, forged or wrong tokens: a 403 page, never the board", async () => {
    const now = Math.floor(Date.now() / 1000);
    const bad: Array<[string, Record<string, string>]> = [
      ["no token", {}],
      ["the email header alone", { "cf-access-authenticated-user-email": EMAIL }],
      ["garbage", { "cf-access-jwt-assertion": "not.a.token" }],
      ["forged signature", { "cf-access-jwt-assertion": await sign(claims(), undefined, other.privateKey) }],
      ["unknown kid", { "cf-access-jwt-assertion": await sign(claims(), { alg: "RS256", kid: "nope" }) }],
      ["alg none", { "cf-access-jwt-assertion": `${b64(JSON.stringify({ alg: "none", kid: "k1" }))}.${b64(JSON.stringify(claims()))}.` }],
      ["HS256", { "cf-access-jwt-assertion": await sign(claims(), { alg: "HS256", kid: "k1" }) }],
      ["expired", { "cf-access-jwt-assertion": await sign(claims({ exp: now - 120 })) }],
      ["not yet valid", { "cf-access-jwt-assertion": await sign(claims({ nbf: now + 600 })) }],
      ["wrong issuer", { "cf-access-jwt-assertion": await sign(claims({ iss: "https://other.cloudflareaccess.com" })) }],
      ["wrong audience", { "cf-access-jwt-assertion": await sign(claims({ aud: ["other"] })) }],
      ["email not allowed", { "cf-access-jwt-assertion": await sign(claims({ email: "eve@example.com" })) }],
    ];
    for (const [why, h] of bad) {
      for (const path of ["/", "/api/profiles", "/api/events"]) {
        const r = await gate(d, path, h);
        expect([why, path, r.status]).toEqual([why, path, 403]);
        expect(r.headers.get("x-ckanban-listener")).toBe("cloudflare");
        expect(r.headers.get("content-type")).toContain("text/html");
        expect(r.text).toContain("isn't open to you");
      }
    }
    // Refusals are logged with the reason, never the token.
    const forged = bad[3][1]["cf-access-jwt-assertion"];
    expect(d.log()).toContain("Cloudflare gate refused a request");
    expect(d.log()).not.toContain(forged.split(".")[2]);
  });

  test("a valid token (header or cookie) is served like the phone", async () => {
    const token = await sign(claims());
    const r = await gate(d, "/api/profiles", { "cf-access-jwt-assertion": token });
    expect(r.status).toBe(200);
    expect(r.headers.get("x-ckanban-listener")).toBe("cloudflare");
    expect(Array.isArray(JSON.parse(r.text))).toBe(true);
    const c = await gate(d, "/api/profiles", { cookie: `CF_Authorization=${token}` });
    expect(c.status).toBe(200);
    // Upper-case email on the token: allowed (case-insensitive).
    const upper = await gate(d, "/api/profiles", { "cf-access-jwt-assertion": await sign(claims({ email: EMAIL.toUpperCase() })) });
    expect(upper.status).toBe(200);
    // Keys were fetched once and cached (twice at most, should the first test take over 30 s).
    expect(certHits).toBeGreaterThan(0);
    expect(certHits).toBeLessThanOrEqual(2);
    // A change from the board's page on its Cloudflare address goes through.
    const made = await gate(d, "/api/profiles", { "cf-access-jwt-assertion": token, origin: `https://${HOST}` }, "POST", { name: "Cloud", path: d.project });
    expect(made.status).toBe(201);
  });

  test("a valid token still needs the board's address as Host, and its page as the Origin of a change", async () => {
    const token = await sign(claims());
    expect((await gate(d, "/api/profiles", { "cf-access-jwt-assertion": token, host: `127.0.0.1:${d.cfPort}` })).status).toBe(403);
    const change = await gate(d, "/api/profiles", { "cf-access-jwt-assertion": token, origin: "https://evil.example" }, "POST", { name: "X", path: d.project });
    expect(change.status).toBe(403);
    // This Mac's own Host isn't let in through the gate's back door either.
    expect((await gate(d, "/api/profiles", { "cf-access-jwt-assertion": token, host: `localhost:${d.port}` })).status).toBe(403);
  });

  test("the profile route is this Mac only, even with a valid token", async () => {
    const token = await sign(claims());
    const r = await gate(d, "/api/debug/profile?seconds=1", { "cf-access-jwt-assertion": token, origin: `https://${HOST}` }, "POST", {});
    expect(r.status).toBe(403);
  });

  test("a valid visit is saved; half-done or off settings refuse at once", async () => {
    // The visit time is written off the request path, in its own file (cloudflare.json is never rewritten by the gate).
    let saved: any = null;
    for (let i = 0; i < 50; i++) {
      try {
        saved = JSON.parse(readFileSync(join(d.home, "cloudflare-visit.json"), "utf8"));
        break;
      } catch {
        await Bun.sleep(100);
      }
    }
    expect(typeof saved?.lastVisitAt).toBe("string");
    expect(JSON.parse(readFileSync(join(d.home, "cloudflare.json"), "utf8")).lastVisitAt).toBeUndefined();
    const token = await sign(claims());
    for (const s of [settings({ stage: "tunnel" }), settings({ enabled: false }), settings({ aud: "" }), settings({ allowedEmails: [] }), settings({ teamDomain: "evil.example.com" })]) {
      writeSettings(d.home, s);
      const r = await gate(d, "/api/profiles", { "cf-access-jwt-assertion": token });
      expect([s, r.status]).toEqual([s, 403]);
    }
    writeSettings(d.home, settings());
    expect((await gate(d, "/api/profiles", { "cf-access-jwt-assertion": token })).status).toBe(200);
  });
});

describe("open sockets end with the gate", () => {
  let d: Daemon;
  beforeAll(async () => {
    d = await startAgentDaemon({
      env: { CKANBAN_CF_CERTS_URL: `http://127.0.0.1:${certs.port}/certs` },
      before: ({ home }) => writeSettings(home, settings()),
    });
  }, 60_000);
  afterAll(async () => {
    await d?.stop();
  }, 30_000);

  async function openShell(token: string, slug: string) {
    let out = "";
    let closed = false;
    const ws = new WebSocket(`ws://127.0.0.1:${d.cfPort}/api/profiles/${slug}/shell`, { headers: { host: HOST, origin: `https://${HOST}`, "cf-access-jwt-assertion": token } } as any);
    ws.binaryType = "arraybuffer";
    ws.onclose = () => {
      closed = true;
    };
    ws.onmessage = (e) => {
      out += typeof e.data === "string" ? e.data : new TextDecoder().decode(e.data as ArrayBuffer);
    };
    await new Promise((ok, no) => {
      ws.onopen = ok;
      ws.onerror = no;
    });
    ws.send(JSON.stringify({ type: "input", data: "echo BEFORE$((40+2))\n" }));
    for (let i = 0; i < 50 && !out.includes("BEFORE42"); i++) await Bun.sleep(100);
    expect(out).toContain("BEFORE42");
    return { ws, isClosed: () => closed };
  }

  test("turning the gate off or changing its emails ends an open shell", async () => {
    const token = await sign(claims());
    const made = await gate(d, "/api/profiles", { "cf-access-jwt-assertion": token, origin: `https://${HOST}` }, "POST", { name: "Cloud", path: d.project });
    expect(made.status).toBe(201);
    const slug = JSON.parse(made.text).slug;

    // Another email list: the open shell ends (the gate follows the settings every 5 s).
    const a = await openShell(token, slug);
    writeSettings(d.home, settings({ allowedEmails: [EMAIL, "second@example.com"] }));
    for (let i = 0; i < 100 && !a.isClosed(); i++) await Bun.sleep(100);
    expect(a.isClosed()).toBe(true);

    // Off: the open shell ends too.
    const b = await openShell(token, slug);
    writeSettings(d.home, settings({ enabled: false }));
    for (let i = 0; i < 100 && !b.isClosed(); i++) await Bun.sleep(100);
    expect(b.isClosed()).toBe(true);
  }, 60_000);

  test("the user's own browser on a ticket opens only for the board's connector, whatever login a program shows", async () => {
    const token = await sign(claims());
    const headers = { "cf-access-jwt-assertion": token, origin: `https://${HOST}` };
    writeSettings(d.home, settings());
    for (let i = 0; i < 100 && !(await gate(d, "/api/profiles", headers).then((r) => r.status === 200, () => false)); i++) await Bun.sleep(100);
    const slug = JSON.parse((await gate(d, "/api/profiles", headers)).text)[0].slug;
    const id = JSON.parse((await gate(d, `/api/profiles/${slug}/tickets`, headers, "POST", { title: "Web", body: "x" })).text).id;
    // This test holds a good login and the right Origin, but isn't the cloudflared the board started.
    for (const path of ["web", "web-pages"]) {
      const r = await gate(d, `/api/profiles/${slug}/tickets/${id}/${path}`, headers);
      expect([path, r.status, r.text.includes("for the user only")]).toEqual([path, 403, true]);
    }
  }, 60_000);

  test("a shell opened with a token about to expire ends when it does", async () => {
    writeSettings(d.home, settings());
    for (let i = 0; i < 100; i++) {
      if ((await fetch(`http://127.0.0.1:${d.cfPort}/`).then(() => true, () => false))) break;
      await Bun.sleep(100);
    }
    const token = await sign(claims());
    const slug = JSON.parse((await gate(d, "/api/profiles", { "cf-access-jwt-assertion": token })).text)[0].slug;
    // exp 58 s ago: still valid within the 60 s leeway, so the shell ends about 2 s after opening.
    const short = await sign(claims({ exp: Math.floor(Date.now() / 1000) - 58 }));
    const s = await openShell(short, slug);
    for (let i = 0; i < 80 && !s.isClosed(); i++) await Bun.sleep(100);
    expect(s.isClosed()).toBe(true);
  }, 30_000);
});

describe("keys can't be fetched", () => {
  let d: Daemon;
  beforeAll(async () => {
    d = await startDaemon({
      env: { CKANBAN_CF_CERTS_URL: "http://127.0.0.1:9/certs" },
      before: ({ home }) => writeSettings(home, settings()),
    });
  }, 60_000);
  afterAll(async () => {
    await d?.stop();
  }, 30_000);

  test("a valid token is refused", async () => {
    const r = await gate(d, "/api/profiles", { "cf-access-jwt-assertion": await sign(claims()) });
    expect(r.status).toBe(403);
    expect(d.log()).toContain("the Cloudflare team's keys couldn't be fetched");
  });
});

describe("not set up", () => {
  let d: Daemon;
  beforeAll(async () => {
    d = await startDaemon({ env: { CKANBAN_CF_CERTS_URL: `http://127.0.0.1:${certs.port}/certs` }, before: ({ home }) => writeSettings(home, settings({ stage: "dns" })) });
  }, 60_000);
  afterAll(async () => {
    await d?.stop();
  }, 30_000);

  test("half-done settings: the gate port doesn't listen", async () => {
    const r = await fetch(`http://127.0.0.1:${d.cfPort}/`, { headers: { host: HOST, "cf-access-jwt-assertion": await sign(claims()) } }).then(
      (res) => res.status,
      () => "refused",
    );
    expect(r).toBe("refused");
  });
});

describe("another program holds the gate port", () => {
  let d: Daemon;
  let held: Server | undefined;
  const stubDir = mkdtempSync(join(tmpdir(), "ck-contract-cf-held-"));
  const STUB = join(stubDir, "cloudflared");
  const STARTED = join(stubDir, "started.txt");
  beforeAll(async () => {
    writeFileSync(STUB, `#!/bin/sh\necho started > "${STARTED}"\nexec sleep 120\n`);
    chmodSync(STUB, 0o755);
    d = await startDaemon({ env: { CKANBAN_CF_CERTS_URL: `http://127.0.0.1:${certs.port}/certs`, CKANBAN_CLOUDFLARED: STUB } });
  }, 60_000);
  afterAll(async () => {
    held?.close();
    await d?.stop();
    rmSync(stubDir, { recursive: true, force: true });
  }, 30_000);

  test("the connector doesn't start, and the Connected step says why; it starts once the port is free", async () => {
    // Another program takes the gate port, then the settings become ready (with a tunnel token).
    held = createServer((c) => c.end());
    await new Promise<void>((ok) => held!.listen(d.cfPort, "127.0.0.1", ok));
    writeFileSync(join(d.home, "cloudflare-tunnel.json"), JSON.stringify({ token: "held-token" }), { mode: 0o600 });
    writeSettings(d.home, settings());
    const st = await until(async () => {
      const s = (await d.api("GET", "/api/remote/cloudflare")).data;
      const step = s.stages?.find((x: any) => x.id === "connector");
      return step?.state === "failed" && /Another program/.test(step.message ?? "") ? s : null;
    }, 20_000, "the Connected step to fail");
    expect(st).toMatchObject({ gate: false, connector: "stopped" });
    // A few more sync rounds: still never started.
    await Bun.sleep(6_000);
    expect(existsSync(STARTED)).toBe(false);
    expect((await d.api("GET", "/api/remote/cloudflare")).data.connector).toBe("stopped");
    // The port is free again: the gate takes it, then the connector starts.
    await new Promise<void>((ok) => held!.close(() => ok()));
    held = undefined;
    await until(async () => {
      const s = (await d.api("GET", "/api/remote/cloudflare")).data;
      return s.gate && s.connector === "running" ? s : null;
    }, 20_000, "gate and connector");
    await until(() => existsSync(STARTED), 10_000, "the stub cloudflared to start");
  }, 60_000);
});
