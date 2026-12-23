// Outside-in contract: the message boxes' screenshot button (contracts/api.md "Screenshot"). Only the board opened on
// this Mac may start a capture: phone access and any forwarded request are refused before the crosshair opens. These
// tests never send a request that would be allowed, so no crosshair ever shows on the Mac running them.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type Daemon, startDaemon } from "./daemon";
import { phone, writeRemoteJson } from "./phone";

let d: Daemon;

beforeAll(async () => {
  d = await startDaemon({ before: ({ home }) => writeRemoteJson(home, true) });
});
afterAll(async () => { await d?.stop(); }, 30_000);

const local = (path: string, init: RequestInit = {}) => fetch(`${d.url}${path}`, init);

describe("screenshot", () => {
  test("the board on this Mac can take one (on a Mac); the phone can't", async () => {
    const r = await d.api("GET", "/api/screenshot");
    expect(r.status).toBe(200);
    expect(r.data).toEqual({ available: process.platform === "darwin" });
    const p = await phone(d, "GET", "/api/screenshot");
    expect(p.status).toBe(200);
    expect(p.data).toEqual({ available: false });
    // A forwarded request on this Mac's port isn't this Mac either.
    const fwd = await d.api("GET", "/api/screenshot", undefined, { "x-forwarded-for": "100.64.0.2" });
    expect(fwd.data).toEqual({ available: false });
  });

  test("phone access is refused without starting a capture", async () => {
    const p = await phone(d, "POST", "/api/screenshot");
    expect(p.status).toBe(403);
    expect(p.text).toContain("Mac it runs on");
    expect(d.log()).not.toContain("screenshot failed");
  });

  test("a forwarded request on this Mac's port is refused", async () => {
    for (const [h, v] of [["x-forwarded-for", "100.64.0.2"], ["forwarded", "for=100.64.0.2"], ["x-real-ip", "10.0.0.5"], ["cf-connecting-ip", "1.2.3.4"], ["tailscale-user-login", "owner@example.com"]]) {
      const r = await local("/api/screenshot", { method: "POST", headers: { [h]: v } });
      expect({ h, status: r.status }).toEqual({ h, status: 403 });
    }
  });

  test("another site's page and a rebound host name are refused by the gate", async () => {
    expect((await local("/api/screenshot", { method: "POST", headers: { origin: "https://evil.example" } })).status).toBe(403);
    const host = await fetch(`http://127.0.0.1:${d.port}/api/screenshot`, { method: "POST", headers: { host: `evil.example:${d.port}` } });
    expect(host.status).toBe(403);
  });
});
