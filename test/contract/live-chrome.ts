// A stand-in Chrome that stays up and answers DevTools, so claims succeed and browsers are really held.
export const LIVE_CHROME = `#!${process.execPath}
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
