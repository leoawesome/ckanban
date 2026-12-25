import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Daemon, until } from "./daemon";
import { startLegacyDaemon as startDaemon } from "./legacy-team";
import { readJsonl } from "./files";
import { asUser } from "./user-browser";

let d: Daemon;
// A stand-in Chrome that stays up and answers DevTools, so claims succeed and browsers are really held.
const CHROME = `#!${process.execPath}
const { writeFileSync, mkdirSync, existsSync } = require("node:fs");
const dir = process.argv.find(a => a.startsWith("--user-data-dir="))?.split("=").slice(1).join("=");
if (!dir) process.exit(0);
const want = Number(process.argv.find(a => a.startsWith("--remote-debugging-port="))?.split("=")[1] ?? 0);
const targets = [{ targetId: "user-tab", type: "page", title: "t", url: "about:blank" }]; let n = 0;
const uuid = crypto.randomUUID();
const s = Bun.serve({ hostname: "127.0.0.1", port: want, fetch(req, srv) {
  const u = new URL(req.url);
  if (u.pathname === "/json/version") return Response.json({ Browser: "Chrome/140.0.0.0", webSocketDebuggerUrl: "ws://127.0.0.1:" + srv.port + "/devtools/browser/" + uuid });
  if (srv.upgrade(req)) return; return Response.json([]);
}, websocket: { message(ws, raw) { const m = JSON.parse(String(raw)); const tab = targets.find(x => "s-" + x.targetId === m.sessionId);
  const r = (result) => ws.send(JSON.stringify({ id: m.id, result, ...(m.sessionId ? { sessionId: m.sessionId } : {}) }));
  switch (m.method) {
    case "Target.createTarget": { const targetId = "own-" + ++n; targets.push({ targetId, type: "page", title: "", url: m.params.url }); return r({ targetId }); }
    case "Target.attachToTarget": return r({ sessionId: "s-" + m.params.targetId });
    case "Target.getTargets": return r({ targetInfos: targets });
    case "Target.getTargetInfo": return r({ targetInfo: {} });
    case "Page.navigate": if (tab) tab.url = m.params.url; return r({ frameId: "f" });
    case "Page.captureScreenshot": return r({ data: "ZmFrZQ==" });
    case "Storage.getCookies": return r({ cookies: [] });
    case "Browser.close": r({}); setTimeout(() => process.exit(0), 50); return;
    case "Runtime.evaluate": { const e = String(m.params.expression); return r({ result: { value: e === "document.readyState" ? "complete" : e.startsWith("({ t: document.title") ? { t: "Example", u: tab?.url ?? "" } : "- heading" } }); }
    default: return r({});
  } } } });
mkdirSync(dir, { recursive: true });
writeFileSync(dir + "/DevToolsActivePort", s.port + "\\n/devtools/browser/" + uuid);
// Ends with the test's folder, also when nobody closes it.
setInterval(() => { if (!existsSync(dir)) process.exit(0); }, 1000);
`;
const SLUG = "qa",
  base = `/api/profiles/${SLUG}/chats`;
const rows = (f: string): any[] => (existsSync(f) ? readJsonl(f) : []);
const user = (m: string, p: string, b?: unknown) => asUser(d.url, m, p, b);
beforeAll(async () => {
  d = await startDaemon({ stubs: { "google-chrome": CHROME } });
  expect((await d.api("POST", "/api/profiles", { name: "QA", path: d.project })).status).toBe(201);
  expect((await user("POST", "/api/board-browsers", { name: "Solo", sharing: "single" })).data.added).toBe("solo");
  expect(
    (
      await user("PATCH", "/api/profiles/qa", {
        browsers: [
          { kind: "board", id: "solo" },
          { kind: "board", id: "everyday" },
        ],
      })
    ).status,
  ).toBe(200);
}, 60000);
afterAll(() => d.stop(), 30_000);

async function chat() {
  const {
    data: { id },
  } = await user("POST", base, { text: "SLEEP", ai: "codex" });
  const servers = await until(
    () =>
      rows(d.env.FAKE_CODEX_LOG).find((l) => l.params?.config?.mcp_servers?.ckanban?.env?.CKANBAN_QUICK_CHAT === `qa/${id}`)
        ?.params.config.mcp_servers ?? null,
    30000,
    "chat launch",
  );
  const args = servers["browser-solo"].args;
  const token = args[args.indexOf("--claim") + 1];
  const claim = () => d.api("POST", "/api/board-browsers/solo/claim", { token });
  return { id, claim, srv: servers["browser-everyday"], path: base + "/" + id };
}
const solo = async () => (await d.api("GET", "/api/board-browsers")).data.boardBrowsers.find((b: any) => b.id === "solo");

test("chat owns a single turn and Free it releases its hold to the first waiter", async () => {
  const a = await chat();
  expect((await a.claim()).status).toBe(200);
  const owner = (await solo()).turn.usedBy;
  const ticket = (await d.api("POST", "/api/profiles/qa/tickets", { title: "Waiting", body: "x" })).data.id;
  const wait = await d.api(
    "POST",
    `/api/profiles/qa/tickets/${ticket}/devices`,
    { action: "take", names: ["solo"], waitMs: 0 },
    { "x-ckanban-run": "qa/" + ticket },
  );
  expect(wait.data.place).toBe(1);
  const device = (await d.api("GET", "/api/devices")).data.find((v: any) => v.name === "solo");
  expect((await user("POST", "/api/devices/solo/free", { profile: owner.slug, id: owner.id })).status).toBe(200);
  expect((await a.claim()).status).toBe(409);
  const after = await solo();
  await user("DELETE", a.path);
  expect(after.turn.usedBy.id).toBe(ticket);
  expect({ holders: after.holders, owners: [owner, device.using[0], wait.data.usedBy[0]] }).toMatchObject({
    holders: [],
    owners: Array(3).fill({ kind: "chat", title: "a quick chat", id: "chat:" + a.id }),
  });
}, 60000);

for (const active of [true, false])
  test(`delete chat screenshots only (active=${active})`, async () => {
    const { id, srv, path, claim } = await chat();
    const p = Bun.spawn([srv.command, ...srv.args], {
      env: { ...d.env, ...(srv.env ?? {}) },
      cwd: d.project,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    const got: any[] = [];
    void (async () => {
      let b = "";
      for await (const c of p.stdout as any) {
        b += new TextDecoder().decode(c);
        let i;
        while ((i = b.indexOf("\n")) >= 0) {
          got.push(JSON.parse(b.slice(0, i)));
          b = b.slice(i + 1);
        }
      }
    })();
    let n = 0;
    const call = async (name: string, args: unknown) => {
      const k = ++n;
      p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: k, method: "tools/call", params: { name, arguments: args } }) + "\n");
      p.stdin.flush();
      return JSON.stringify(await until(() => got.find((g) => g.id === k) ?? null, 30000, name)).slice(0, 400);
    };
    try {
      await call("browser_navigate", { url: "https://example.com/" });
      expect(await call("browser_take_screenshot", { filename: "test" })).toContain("Saved to");
      const dir = join(d.home, "profiles", SLUG, "chats");
      const other = join(dir, id + "x", "outputs");
      const unrelated = join(dir, id, "keep.txt");
      if (active) writeFileSync(unrelated, "keep");
      mkdirSync(other, { recursive: true });
      writeFileSync(join(other, "test.png"), "keep");
      expect(existsSync(join(dir, id, "outputs", "test.png"))).toBe(true);
      if (!active) {
        expect((await user("POST", path + "/stop", {})).status).toBe(200);
        expect((await claim()).status).toBe(403);
        expect(await call("browser_snapshot", {})).toContain('"isError":true');
        await until(async () => (await d.api("GET", path)).data.running === false, 30000, "stopped");
      }
      expect((await user("DELETE", path)).status).toBe(204);
      expect((await claim()).status).toBe(403);
      expect(existsSync(join(other, "test.png"))).toBe(true);
      const denied = (await call("browser_navigate", { url: "https://example.org/" })).includes('"isError":true');
      expect(denied).toBe(true);
      expect(existsSync(join(dir, id, "outputs"))).toBe(false);
      expect(existsSync(unrelated)).toBe(active);
      expect(existsSync(join(dir, id))).toBe(active);
    } finally {
      p.kill();
    }
  }, 90000);
