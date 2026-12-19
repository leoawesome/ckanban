import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, mock, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/#/~messages" });
afterAll(() => GlobalRegistrator.unregister());
Object.assign(globalThis, { EventSource: class { addEventListener() {} close() {} } });
mock.module("../features/looks/builtin", () => ({ BOARD_LOOK: { id: "board" }, BUILTIN_LOOKS: [] }));
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
const { createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { App } = await import("./App");

test("Back from a ticket returns focus to Alerts without a drawer", async () => {
  const at = new Date().toISOString();
  const ticket = { id: "t_one", title: "Sample", status: "backlog", tags: [], createdAt: at, updatedAt: at, body: "" };
  const alert = { id: "first", board: "east", ticketId: ticket.id, tickets: 1, oneLine: "Check", at, reminders: 0 };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string) => {
    const path = new URL(url, location.href).pathname;
    const data = path === "/api/profiles" ? [{ slug: "east", name: "East", path: "/demo" }]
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
  } finally {
    root.unmount();
    globalThis.fetch = originalFetch;
  }
});
