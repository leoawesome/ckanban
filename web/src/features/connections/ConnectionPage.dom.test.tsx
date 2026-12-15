// A connection's page in a browser-like page (happy-dom): opening a connected one loads its tools in the background
// (so the board keeps the list for runs and scripts), a failed load leaves the page as it is, and every switch is
// named after its AI. React and the page load after the page exists (react-dom reads `window` when it loads).
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { ConnectionPage } = await import("./ConnectionPage");
import type { Connection } from "../../lib/api/types/connections";

const conn = (over: Partial<Connection> = {}): Connection => ({
  id: "k1", name: "Notion", slug: "notion", kind: "mcp", url: "https://mcp.notion.com/mcp", status: "connected", error: null,
  readOnly: false, ais: { claude: true, codex: true, gemini: true, grok: true }, automations: true, boards: "all", boardNames: [],
  signedInAt: "2026-12-14T10:00:00Z", usedBy: 0, usedByNames: [], replacesClaude: null, movedFrom: null,
  createdAt: "2026-12-14T10:00:00Z", savedAt: "2026-12-14T10:00:00Z", ...over,
});

let calls: string[] = [];
let answer: () => Response = () => new Response("[]", { headers: { "content-type": "application/json" } });
beforeEach(() => {
  calls = [];
  globalThis.fetch = (async (url: string | URL | Request) => {
    calls.push(String(url));
    return answer();
  }) as unknown as typeof fetch;
});

let unmount: (() => void) | null = null;
afterEach(() => {
  unmount?.();
  unmount = null;
  document.body.innerHTML = "";
});

const state = { connections: [], claude: [], boards: [{ slug: "kanban", name: "kanban" }], ais: [] };

async function render(c: ReturnType<typeof conn>) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(createElement(ConnectionPage, { c, state, onBack: () => {}, onChanged: () => {}, onSignIn: () => {}, signingIn: false }));
  });
  unmount = () => act(() => root.unmount());
  return host;
}

const toolLoads = () => calls.filter((u) => u.includes("/api/connections/k1/tools"));

test("opening a connected connection loads its tools once, in the background", async () => {
  await render(conn({ name: "Linear", signedInAt: null }));
  expect(toolLoads()).toHaveLength(1);
});

test("a connection that isn't signed in loads nothing", async () => {
  await render(conn({ status: "pending" }));
  expect(toolLoads()).toHaveLength(0);
});

test("a failed tool load leaves the page as it is", async () => {
  answer = () => new Response(JSON.stringify({ error: "Linear didn't answer" }), { status: 502, headers: { "content-type": "application/json" } });
  const host = await render(conn({ name: "Linear" }));
  expect(toolLoads()).toHaveLength(1);
  expect(host.querySelector("h3")?.textContent).toBe("Linear");
  expect(host.textContent).not.toMatch(/didn't answer/);
});

test("each switch is named after its AI, and the automations one too", async () => {
  const host = await render(conn());
  const names = [...host.querySelectorAll<HTMLInputElement>("input[role=switch]")].map((i) => i.getAttribute("aria-label"));
  expect(names).toEqual(["Claude", "Codex", "Gemini", "Grok", "Automations"]);
});
