import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, mock, test } from "bun:test";
import { find, settled, until } from "../lib/pageWait";

GlobalRegistrator.register({ url: "http://localhost:4000/#/east" });
afterAll(() => GlobalRegistrator.unregister());
Object.assign(globalThis, { EventSource: class { addEventListener() {} close() {} } });
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
const { createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { App } = await import("./App");

test("a ticket link waits for its ID lookup, handles absence and retries failures", async () => {
  history.replaceState(null, "", "#/east/t_missing");
  const originalFetch = globalThis.fetch;
  const pending: ((response: Response) => void)[] = [];
  globalThis.fetch = (async (url: string) => {
    const { pathname, searchParams } = new URL(url, location.href);
    if (searchParams.get("scope") === "ids") return new Promise<Response>(resolve => pending.push(resolve));
    if (pathname === "/api/profiles") return Response.json([{ slug: "east", name: "East", path: "/demo" }]);
    if (pathname.endsWith("/tickets")) return Response.json({ tickets: [], doneTotal: 1 });
    return new Promise(() => {});
  }) as unknown as typeof fetch;
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const wait = until;
  const button = (label: string) => [...document.querySelectorAll("button")].find(b => b.textContent === label);
  const missing = () => document.body.textContent!.includes("We couldn’t find this ticket");
  try {
    root.render(createElement(App));
    await wait(() => pending.length === 1);
    expect(missing()).toBe(false);
    pending.shift()!(Response.json({ tickets: [], doneTotal: 1 }));
    await wait(missing);
    button("Back to board")!.click();
    await wait(() => location.hash === "#/east" && !missing());
    location.hash = "#/east/t_old";
    await wait(() => pending.length === 1);
    const late = pending.shift()!;
    location.hash = "#/east/t_done";
    await wait(() => pending.length === 1);
    late(Response.json({ tickets: [], doneTotal: 1 }));
    await settled(10);
    expect(missing()).toBe(false);
    pending.shift()!(Response.json({ error: "Unavailable" }, { status: 503 }));
    await wait(() => !!button("Try again"));
    expect(missing()).toBe(false);
    button("Try again")!.click();
    await wait(() => pending.length === 1);
    const at = new Date().toISOString();
    const done = { id: "t_done", title: "Late result", status: "done", tags: [], createdAt: at, updatedAt: at, body: "" };
    pending.shift()!(Response.json({ tickets: [done], doneTotal: 1 }));
    await wait(() => !!document.querySelector("aside.panel"));
    expect(missing()).toBe(false);
    expect(pending.length).toBe(0);
  } finally {
    root.unmount();
    globalThis.fetch = originalFetch;
  }
});
