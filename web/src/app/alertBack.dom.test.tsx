import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, mock, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/#/~messages" });
afterAll(() => GlobalRegistrator.unregister());
Object.assign(globalThis, { EventSource: class { addEventListener() {} close() {} } });
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
const { createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { App } = await import("./App");

test("Back restores Alerts focus and B opens a Less used board without a drawer", async () => {
  const at = new Date().toISOString();
  const ticket = { id: "t_one", title: "Sample", status: "backlog", tags: [], createdAt: at, updatedAt: at, body: "" };
  const alert = { id: "first", board: "east", ticketId: ticket.id, tickets: 1, oneLine: "Check", at, reminders: 0 };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string) => {
    const path = new URL(url, location.href).pathname;
    const data = path === "/api/profiles" ? [{ slug: "east", name: "East", path: "/demo" }, { slug: "west", name: "West", path: "/west", lessUsed: true }]
      : path.endsWith("/tickets") ? { tickets: [ticket], doneTotal: 0 }
      : path.endsWith("/alerts") ? { waiting: [alert], handled: [], open: 1 } : null;
    return data ? Response.json(data) : new Promise(() => {});
  }) as unknown as typeof fetch;
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const wait = async (selector: string) => {
    for (let i = 0; i < 50 && !document.querySelector(selector); i++) await Bun.sleep(10);
    const el = document.querySelector<HTMLElement>(selector);
    expect(el).toBeTruthy();
    return el!;
  };
  try {
    root.render(createElement(App));
    const open = await wait(".alerts-page .alert-open");
    open.focus();
    open.click();
    await wait("aside.panel");
    history.back();
    const restored = await wait(".alerts-page .alert-open");
    expect(!!document.querySelector("aside.panel")).toBe(false);
    await wait(".alerts-page .alert-open:focus");
    expect(document.activeElement === restored).toBe(true);

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "b", code: "KeyB" }));
    (await wait(".board-switcher .bs-group")).click();
    (await wait("#bs-west")).click();
    await wait("h1.sr-only");
    expect(document.querySelector("h1.sr-only")?.textContent).toBe("West");
    expect(location.hash).toBe("#/west");
    expect(document.querySelector(".alerts-page, .board-switcher, aside.panel") === null).toBe(true);
  } finally {
    root.unmount();
    globalThis.fetch = originalFetch;
  }
});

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
  const wait = async (ready: () => boolean) => {
    for (let i = 0; i < 80 && !ready(); i++) await Bun.sleep(10);
    expect(ready()).toBe(true);
  };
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
    await Bun.sleep(10);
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

test("Schedules in the dock leaves Alerts and opens the page", async () => {
  history.replaceState(null, "", "#/~messages");
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string) => {
    const path = new URL(url, location.href).pathname;
    const data = path === "/api/profiles" ? [{ slug: "east", name: "East", path: "/demo" }]
      : path.endsWith("/tickets") ? { tickets: [], doneTotal: 0 }
      : path.endsWith("/alerts") ? { waiting: [], handled: [], open: 0 } : null;
    return data ? Response.json(data) : new Promise(() => {});
  }) as unknown as typeof fetch;
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const wait = async (ready: () => unknown) => {
    for (let i = 0; i < 80 && !ready(); i++) await Bun.sleep(10);
    expect(!!ready()).toBe(true);
  };
  try {
    root.render(createElement(App));
    await wait(() => document.querySelector(".alerts-page") && document.querySelector('.dock [aria-label="Schedules"]'));
    document.querySelector<HTMLElement>('.dock [aria-label="Schedules"]')!.click();
    await wait(() => document.querySelector(".routine-page"));
    expect(document.querySelector(".alerts-page")).toBeNull();
    expect(location.hash).toBe("#/east");
  } finally {
    root.unmount();
    globalThis.fetch = originalFetch;
  }
});
