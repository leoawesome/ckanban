// The chat's own start buttons share the ticket panel's lock (ticket/startOnce.ts): one press, one request.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import type { SessionEntry, Ticket } from "../../lib/api";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, EventSource: class extends EventTarget { close() {} } });
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
let entries: Partial<SessionEntry>[] = [];
const sent: any[] = [];
let answer = () => {};
globalThis.fetch = (async (url: unknown, init: RequestInit = {}) => {
  if (init.method === "PATCH") {
    sent.push(JSON.parse(String(init.body)));
    const r = Promise.withResolvers<Response>();
    answer = () => r.resolve(Response.json({}));
    return r.promise;
  }
  return String(url).match(/\/files|\/outputs/) ? Response.json([]) : String(url).includes("/status") ? Response.json(null)
    : Response.json({ runs: [], files: [], options: [], start: 0, entries });
}) as unknown as typeof fetch;
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { Chat } = await import("./Chat");
const root = createRoot(document.body.appendChild(document.createElement("div")));
afterAll(() => { act(() => root.unmount()); return GlobalRegistrator.unregister(); });
beforeEach(() => { sent.length = 0; entries = []; });
let n = 0;
async function open(ticket: Partial<Ticket>) {
  const t = { id: `t${++n}`, title: "Test", status: "backlog", sessionId: "s", body: "B", ...ticket } as Ticket;
  await act(async () => root.render(createElement(Chat, { slug: "board", ticket: t, tickets: [t], onOpenTicket() {}, onError() {} })));
}
const button = (label: RegExp) => [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => label.test(b.textContent!))!;
const press = (b: HTMLButtonElement) => act(async () => { b.disabled = false; b.click(); });

for (const [name, ticket, first, busy, body] of [
  ["Move to Planning", {}, /^Move to Planning/, /^Moving…/, { status: "planning", sawStatus: "backlog" }],
  ["Start this task", { tool: true, waitsForStart: true }, /^Start this task/, /^Starting…/, { status: "ready", sawStatus: "backlog" }],
] as const) test(name, async () => {
  await open(ticket as never);
  await press(button(first));
  expect(button(busy).disabled).toBe(true);
  await press(button(busy));
  expect(sent).toEqual([body]);
  await act(async () => answer());
  expect(button(first).disabled).toBe(false);
});

test("the proposal card's Start work", async () => {
  entries = [{ uuid: "p", role: "assistant", kind: "text", text: "", at: "2026-12-01T00:00:00.000Z", proposal: { title: "Test", description: "B" } } as never];
  await open({ status: "planning" });
  await press(button(/^Start work/));
  expect(button(/^Starting…/).disabled).toBe(true);
  await press(button(/^Starting…/));
  expect(sent).toEqual([{ status: "ready", freshChat: false, sawStatus: "planning" }]);
  await act(async () => answer());
});
