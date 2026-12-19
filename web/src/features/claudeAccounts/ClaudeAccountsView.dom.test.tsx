import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";

GlobalRegistrator.register();
let source: EventSource;
const original = { fetch, EventSource: globalThis.EventSource };
const reads: Array<(response: Response) => void> = [];
const requests: string[] = [];
Object.assign(globalThis, {
  IS_REACT_ACT_ENVIRONMENT: true,
  EventSource: class {
    constructor() { source = this as unknown as EventSource; }
    close() {}
  },
  fetch: (url: string, init: RequestInit) => {
    if (url === "/api/avatars" && init.method === "GET") return Promise.resolve(Response.json({}));
    requests.push(`${init.method} ${url}`);
    return new Promise<Response>((resolve) => reads.push(resolve));
  },
});
afterAll(() => {
  Object.assign(globalThis, original);
  return GlobalRegistrator.unregister();
});
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { ClaudeAccountsView } = await import("./ClaudeAccountsView");

test("shared accounts recover after 503, keep stale rows and respect newer events", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const view = (key: string) => createElement(ClaudeAccountsView, { key, onBack() {} });
  const answer = (i: number, data?: unknown) => act(async () => {
    reads[i](data ? Response.json(data) : new Response("Unavailable", { status: 503 }));
  });
  const retry = () => Array.from(host.querySelectorAll("button")).find(b => b.textContent === "Retry")!;
  const accounts = ["A", "B"].map(name => ({ id: name, name, email: name + "@example.test", signedIn: true }));
  const state = { accounts, active: "A", chrome: "A", home: "A", auto: true };
  try {
    await act(async () => root.render([view("one"), view("two")]));
    expect(host.textContent).toContain("Loading");
    expect(reads).toHaveLength(1);
    await answer(0);
    expect(host.textContent).toContain("Couldn't load Claude accounts");
    const button = retry();
    button.focus();
    act(() => { button.click(); button.click(); });
    expect(reads).toHaveLength(2);
    await answer(1);
    expect(document.activeElement === retry()).toBe(true);
    act(() => retry().click());
    await answer(2, state);
    expect(host.querySelectorAll(".acct-view")).toHaveLength(2);
    expect(host.textContent).toContain("B@example.test");
    const reconnect = () => act(() => {
      source.onerror!(new Event("error"));
      source.onopen!(new Event("open"));
    });
    reconnect();
    await answer(3);
    expect(host.textContent).toContain("out of date");
    expect(host.textContent).toContain("B@example.test");
    act(() => retry().click());
    act(() => source.onmessage!(new MessageEvent("message", { data: JSON.stringify({
      type: "claude-accounts.updated", state: { ...state, accounts: [] },
    }) })));
    await answer(4, state);
    expect(host.textContent).toContain("No Claude accounts");
    expect(host.textContent).not.toContain("Retry");
    expect(requests).toEqual(Array(5).fill("GET /api/claude-signin/accounts"));
  } finally {
    act(() => root.unmount());
  }
});
