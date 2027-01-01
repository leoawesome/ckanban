// A connection's page in a browser-like page (happy-dom): opening a connected one loads its tools in the background
// (so the board keeps the list for runs and scripts), a failed load leaves the page as it is, and every switch is
// named after its AI. React and the page load after the page exists (react-dom reads `window` when it loads).
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
Object.assign(globalThis, { EventSource: class { addEventListener() {} close() {} } });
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

/** Answers the page's PATCH; everything else as an empty list. */
let sent: unknown[] = [];
const saves = (reply: (body: Record<string, unknown>) => Response) => {
  sent = [];
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    if (init?.method !== "PATCH") return Response.json([]);
    sent.push(JSON.parse(String(init.body)));
    return reply(sent.at(-1) as Record<string, unknown>);
  }) as unknown as typeof fetch;
};
const foot = () => document.querySelector(".cx-page .bset-foot");
const note = () => document.querySelector(".cx-page .bset-foot-note")?.textContent;
const saveButton = () => foot()!.querySelector<HTMLButtonElement>("button.primary")!;
const flip = (name: string) => act(async () => { document.querySelector<HTMLInputElement>(`[aria-label="${name}"]`)!.click(); });

test("no Save bar until something changed; it counts the changes and goes when they are taken back", async () => {
  await render(conn());
  expect(!!foot()).toBe(false);
  await flip("Codex");
  await flip("Automations");
  expect([note(), saveButton().textContent, saveButton().disabled]).toEqual(["2 unsaved changes", "Save", false]);
  await flip("Codex");
  await flip("Automations");
  expect(!!foot()).toBe(false);
});

test("a switch saves nothing by itself; Save sends it, the bar says Saved for a moment and goes", async () => {
  saves((body) => Response.json({ ...conn(), ...body }));
  await render(conn());
  await flip("Codex");
  expect(sent).toEqual([]);
  await act(async () => saveButton().click());
  expect(sent).toEqual([{ ais: { claude: true, codex: false, gemini: true, grok: true }, automations: true, boards: "all" }]);
  expect(note()).toBe("Saved.");
  await act(async () => { await new Promise((r) => setTimeout(r, 4200)); });
  expect(!!foot()).toBe(false);
  expect(document.querySelector<HTMLInputElement>('[aria-label="Codex"]')!.checked).toBe(false);
}, 10_000);

test("an error keeps the bar, the reason and the change; the next change clears the reason", async () => {
  saves(() => Response.json({ error: "The disk is full" }, { status: 500 }));
  await render(conn());
  await flip("Codex");
  await act(async () => saveButton().click());
  expect(note()).toContain("The disk is full");
  expect(saveButton().disabled).toBe(false);
  expect(document.querySelector<HTMLInputElement>('[aria-label="Codex"]')!.checked).toBe(false);
  await flip("Grok");
  expect(note()).toBe("2 unsaved changes");
});

test("while it saves the bar stays and the page can't be changed", async () => {
  const wait = Promise.withResolvers<Response>();
  globalThis.fetch = (async (_url: string, init?: RequestInit) => (init?.method === "PATCH" ? wait.promise : Response.json([]))) as unknown as typeof fetch;
  await render(conn());
  await flip("Codex");
  await act(async () => saveButton().click());
  expect([saveButton().textContent, saveButton().disabled, document.querySelector(".cx-body")!.hasAttribute("inert")]).toEqual(["Saving…", true, true]);
  await act(async () => wait.resolve(Response.json(conn({ ais: { claude: true, codex: false, gemini: true, grok: true } }))));
  expect(note()).toBe("Saved.");
});

test("no board picked: the reason stands beside a Save that is off, once", async () => {
  const host = await render(conn());
  await act(async () => host.querySelectorAll<HTMLInputElement>("input[type=radio]")[1].click());
  expect([note(), saveButton().disabled]).toEqual(["Pick at least one board", true]);
  expect(host.textContent!.match(/Pick at least one board/g)).toHaveLength(1);
  await act(async () => host.querySelector<HTMLButtonElement>(".cx-chip")!.click());
  expect([note(), saveButton().disabled]).toEqual(["1 unsaved change", false]);
});
