import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { ConnectionsDialog } = await import("./ConnectionsDialog");

const originalFetch = globalThis.fetch;
let root: ReturnType<typeof createRoot>;
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  globalThis.fetch = originalFetch;
});

const get = (selector: string) => document.querySelector<HTMLElement>(selector)!;
const click = async (selector: string) => act(async () => { get(selector).click(); });
async function openDraft() {
  globalThis.fetch = (async (url) => Response.json(String(url).includes("connections")
    ? { connections: [], claude: [], boards: [], ais: [] } : String(url).includes("passes") ? { passes: [] } : [])) as typeof fetch;
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(createElement(ConnectionsDialog, { state: null, onClose: () => root.render(null) })));
  await click(".cx-toolbar button");
  const input = document.querySelector<HTMLInputElement>(".cx-add input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "https://example.org/tools");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(input.value).toBe("https://example.org/tools");
}

test("Teammate tab round trip retains the address and keeps inactive controls out of focus", async () => {
  await openDraft();
  await click('[role=tab]:last-child');
  const hidden = get(".cx-add")?.closest("[hidden][inert]");
  await click('[role=tab]:first-child');
  expect(document.querySelector<HTMLInputElement>(".cx-add input")!.value).toBe("https://example.org/tools");
  expect(hidden).toBeTruthy();
  for (const tab of document.querySelectorAll("[role=tab]")) {
    expect(document.getElementById(tab.getAttribute("aria-controls")!)?.getAttribute("aria-labelledby")).toBe(tab.id);
  }
});

test("a hidden draft guards close until discarded", async () => {
  await openDraft();
  const close = '.modal-head [aria-label="Close"]';
  await click('[role=tab]:last-child');
  await click(close);
  expect(get('[role=alertdialog]').textContent).toContain("Discard changes?");
  await click(".confirm-actions button");
  await click('[role=tab]:first-child');
  expect(document.querySelector<HTMLInputElement>(".cx-add input")!.value).toBe("https://example.org/tools");
  await click(close);
  await click(".confirm-actions button:last-child");
  expect(get(".cx-add")).toBeNull();
});

test("keyboard navigation focuses the selected tab without resetting the form", async () => {
  await openDraft();
  const selected = '.conn-tabs [aria-selected="true"]';
  for (const key of ["ArrowRight", "ArrowLeft", "End", "Home"]) {
    await act(async () => {
      get(selected).dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
      await new Promise(requestAnimationFrame);
    });
    expect(document.activeElement === get(selected)).toBe(true);
    expect(get(selected).textContent).toBe(key === "ArrowRight" || key === "End" ? "Teammate connections" : "Board connections");
  }
  expect(document.querySelector<HTMLInputElement>(".cx-add input")!.value).toBe("https://example.org/tools");
});

const board = (slug: string) => ({ slug, name: slug });
const config = { name: "demo", scope: "board", transport: "stdio", command: "sample", env: [{ key: "TEST", value: "dummy" }] };
const keys = '[role=tab]:last-child';
const connections = '[role=tab]:first-child';
const value = () => document.querySelector<HTMLInputElement>('[aria-label="Value"]');
async function editFixture(load = async () => Response.json(config)) {
  const writes: string[] = [];
  globalThis.fetch = (async (url, init) => {
    if (init?.method === "PUT") writes.push(JSON.parse(String(init.body)).board);
    if (String(url).includes("/config")) return load();
    return Response.json(String(url).includes("connections") ? { connections: [], claude: [] }
      : String(url).includes("passes") ? { passes: [] } : []);
  }) as typeof fetch;
  root = createRoot(document.body.appendChild(document.createElement("div")));
  const render = async (slug: string, targets = ["alpha", "beta"], target = "sample") => {
    const server = { ...config, status: "connected", target, boards: targets.map(board) };
    const state = { servers: targets.length ? [server] : [], unparsed: [] };
    await act(async () => root.render(createElement(ConnectionsDialog, {
      board: board(slug), state: state as unknown as import("../../lib/api").McpState, onClose: () => root.render(null),
    })));
  };
  await render("alpha");
  await click(".conn-card .conn-actions button");
  return { render, writes };
}

test("leaving the panel masks a revealed variable without losing the value", async () => {
  const { writes } = await editFixture();
  await click(".secret-eye");
  expect(value()?.type).toBe("text");
  await click(keys);
  await click(connections);
  expect(value()?.type).toBe("password");
  expect(value()?.value).toBe("dummy");
  expect(writes).toEqual([]);
});

test("hidden edits cannot follow navigation to a board with the same tool", async () => {
  const { render, writes } = await editFixture();
  expect(!!value()).toBe(true);
  await click(keys);
  await render("beta");
  await click(connections);
  expect(!!value()).toBe(false);
  expect(writes).toEqual([]);
});

test("changing the target while hidden invalidates the edit even if it returns", async () => {
  const { render } = await editFixture();
  expect(!!value()).toBe(true);
  await click(keys);
  await render("alpha", ["beta"]);
  await render("alpha");
  await click(connections);
  expect(!!value()).toBe(false);
});

test("a late config cannot reopen an edit after removal and replacement", async () => {
  const pending = Promise.withResolvers<Response>();
  const { render } = await editFixture(() => pending.promise);
  await render("alpha", []);
  await render("alpha");
  await act(async () => pending.resolve(Response.json(config)));
  expect(!!value()).toBe(false);
});

test("navigation drops a pending load before its result arrives", async () => {
  const pending = Promise.withResolvers<Response>();
  const { render, writes } = await editFixture(() => pending.promise);
  await render("beta");
  await act(async () => pending.resolve(Response.json(config)));
  expect(!!value()).toBe(false);
  expect(writes).toEqual([]);
});

test("an unchanged edit saves to the loaded board even after reordering", async () => {
  const { render, writes } = await editFixture();
  await render("alpha", ["beta", "alpha"]);
  await click(".conn-card form [type=submit]");
  expect(writes).toEqual(["alpha"]);
  expect(!!value()).toBe(false);
});

test("a replacement command on the same board invalidates the old form", async () => {
  const { render } = await editFixture();
  await render("alpha", ["alpha"], "replacement");
  expect(!!value()).toBe(false);
});

test("a pasted key stays masked and guarded after returning", async () => {
  await openDraft();
  await click(".cx-add [role=radio]:last-child");
  const field = () => document.querySelector<HTMLInputElement>(".cx-add .secret-field input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field(), "dummy");
    field().dispatchEvent(new Event("input", { bubbles: true }));
  });
  await click(".secret-eye");
  expect(field().type).toBe("text");
  await click(keys);
  await click(connections);
  expect(field().type).toBe("password");
  expect(field().value).toBe("dummy");
  await click('.modal-head [aria-label="Close"]');
  expect(!!get('[role=alertdialog]')).toBe(true);
});

test("account tools have no management actions and only effective access appears", async () => {
  const calls: string[] = [];
  globalThis.fetch = (async (url, init) => {
    calls.push((init?.method ?? "GET") + " " + url);
    return Response.json(String(url).includes("connections")
      ? { connections: [], claude: [], teammateAccess: String(url).endsWith("board=alpha") ? ["Slack"] : [] }
      : String(url).includes("passes") ? { passes: [{ id: "b", kind: "key", board: "beta", name: "Other key" }] } : []);
  }) as typeof fetch;
  root = createRoot(document.body.appendChild(document.createElement("div")));
  for (const slug of ["alpha", "beta"]) {
    const servers = ["Slack", "Gmail"].map(name => ({ name: "claude.ai " + name, status: "connected", scope: "claude.ai" }));
    const state = { servers, checkedAt: "2026-12-01T00:00:00Z", unparsed: [] } as unknown as import("../../lib/api").McpState;
    await act(async () => root.render(createElement(ConnectionsDialog, { board: board(slug), state, onClose() {} })));
    expect(document.body.textContent).not.toContain("Gmail");
    expect(document.body.textContent?.includes("Other key")).toBe(slug === "beta");
    await click('[role=tab]:last-child');
    const panel = get('[role=tabpanel]:not([hidden])');
    expect(panel.textContent).toContain(slug === "alpha" ? "Slack" : "No teammate connections");
    expect(panel.querySelector("button,a,input")).toBeNull();
    expect(document.querySelector('a[href*="claude.ai"]')).toBeNull();
  }
  expect(calls.every(call => call.startsWith("GET "))).toBe(true);
});

test("access retry stays read-only through another failure and recovery", async () => {
  let offline = true;
  const methods: string[] = [];
  globalThis.fetch = (async (url, init) => {
    methods.push(init?.method ?? "GET");
    if (String(url).includes("passes")) return Response.json({ passes: [] });
    return offline ? Response.json({ error: "Offline" }, { status: 503 })
      : Response.json({ connections: [], claude: [], teammateAccess: ["Slack"] });
  }) as typeof fetch;
  root = createRoot(document.body.appendChild(document.createElement("div")));
  const state = { servers: [], checkedAt: "2026-12-01", unparsed: [] } as unknown as import("../../lib/api").McpState;
  await act(async () => root.render(createElement(ConnectionsDialog, { board: board("alpha"), state, onClose() {} })));
  await click(keys);
  const panel = '[role=tabpanel]:not([hidden])';
  const retry = panel + " button";
  expect(get(retry)?.textContent).toContain("Retry");
  await click(retry);
  expect(get(panel).textContent).toContain("Couldn’t confirm access");
  offline = false;
  await click(retry);
  expect(get(panel).textContent).toContain("Slack");
  expect(get(panel).querySelector("button,input,a")).toBeNull();
  expect(methods.every(m => m === "GET")).toBe(true);
});
