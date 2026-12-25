// Start work and Move to Planning go out once: while the first press waits for its answer, no other way in sends again.
// The real panel; the chat's own buttons are tested in features/chat/startOnce.dom.test.tsx.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import type { Profile, Status, Ticket } from "../../lib/api";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, EventSource: class { close() {} addEventListener() {} } });
window.matchMedia = ((q: string) => ({ get matches() { return q.includes("max-width: 720px") && innerWidth <= 720; }, addEventListener() {}, removeEventListener() {} })) as never;
afterAll(() => GlobalRegistrator.unregister());
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
// The phone's bar is drawn by the chat.
mock.module("../chat/Chat", () => ({ Chat: ({ turnBar }: any) => turnBar?.render(null, null) ?? null, AiNote: () => null }));
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { TicketDrawer } = await import("./TicketDrawer");
const { setServerConfirm } = await import("../../lib/api");

type Sent = { body: any; answer: (body: object, status?: number) => Promise<void> };
const sent: Sent[] = [];
globalThis.fetch = (async (_url: string, init: RequestInit = {}) => {
  if (init.method !== "PATCH") return new Response("", { status: 404 });
  const reply = Promise.withResolvers<Response>();
  sent.push({ body: JSON.parse(String(init.body)), answer: (b, status = 200) => act(async () => { reply.resolve(Response.json(b, { status })); await Bun.sleep(5); }) });
  return reply.promise;
}) as unknown as typeof fetch;

let root: ReturnType<typeof createRoot>;
let n = 0;
let errors: string[] = [];
beforeEach(() => {
  sent.length = 0;
  errors = [];
  Object.assign(window, { innerWidth: 1280 });
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(async () => {
  for (const s of sent) await s.answer({});
  setServerConfirm(null);
  await act(async () => root.unmount());
  document.body.innerHTML = "";
  localStorage.clear();
});
const at = "2026-12-01T00:00:00.000Z";
async function open(status: Status, more: Partial<Ticket> = {}) {
  const ticket = { id: `t${++n}`, teammate: "claude", title: "Opening hours", body: "Words", status, tags: [], createdAt: at, updatedAt: at, ...more } as unknown as Ticket;
  await act(async () => root.render(createElement(TicketDrawer, { profile: { slug: "sample", provider: "claude" } as Profile, ticket, tickets: [ticket], onOpenTicket() {}, onClose() {}, onMove() {} } as never)));
  return ticket;
}
const buttons = (label: RegExp, within = "body") => [...document.querySelectorAll<HTMLButtonElement>(`${within} button`)].filter((b) => label.test(b.textContent!));
const press = (b?: HTMLElement) => act(async () => { b!.click(); await Bun.sleep(5); });
const key = (k: string, more: KeyboardEventInit = {}) => act(async () => {
  document.querySelector(".action-stack")!.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...more }));
});
const next = () => key("Enter", { shiftKey: true, metaKey: true });

test("Start work says Starting… and sends once: button, ⌘⇧Enter, R and Change status", async () => {
  await open("backlog", { runCount: 1 });
  await press(buttons(/^Start work/)[0]);
  expect(sent.map((s) => s.body)).toEqual([{ status: "ready", sawStatus: "backlog" }]);
  const [b] = buttons(/^Starting…/);
  expect(b.disabled).toBe(true);
  expect(buttons(/^Refine with/)[0].disabled).toBe(true);
  expect(document.querySelector<HTMLButtonElement>(".status-pill button")!.disabled).toBe(true);
  b.disabled = false;
  await press(b);
  await next();
  await key("r");
  expect(sent).toHaveLength(1);
  await sent[0].answer({ error: "Not possible now." }, 400);
  expect(buttons(/^Start work/)[0].disabled).toBe(false);
});

test("without a description Start work goes to Planning, and stays off until the answer though the live update came first", async () => {
  await open("backlog", { body: "", runCount: 0 });
  await press(buttons(/^Start work/)[0]);
  expect(sent.map((s) => s.body)).toEqual([{ status: "planning", sawStatus: "backlog" }]);
  n--;
  await open("planning", { body: "", runCount: 0 });
  expect(buttons(/^Starting…/)[0].disabled).toBe(true);
  await next();
  expect(sent).toHaveLength(1);
  await sent[0].answer({});
  expect(buttons(/^Start work/)[0].disabled).toBe(false);
});

test("Refine says Moving…; R sends it once", async () => {
  await open("backlog");
  await key("r");
  await key("r");
  expect(buttons(/^Moving…/)).toHaveLength(1);
  await next();
  expect(sent.map((s) => s.body)).toEqual([{ status: "planning", sawStatus: "backlog" }]);
});

test("the phone's bar", async () => {
  Object.assign(window, { innerWidth: 390 });
  await open("planning");
  await press(buttons(/^Start work/, ".turn-bar")[0]);
  const [b] = buttons(/^Starting…/, ".turn-bar");
  expect(b.disabled).toBe(true);
  b.disabled = false;
  await press(b);
  expect(sent.map((s) => s.body)).toEqual([{ status: "ready", sawStatus: "planning" }]);
});

test("the status it showed goes along again after the board's question", async () => {
  setServerConfirm(async () => "anyway");
  await open("planning");
  await press(buttons(/^Start work/)[0]);
  await sent[0].answer({ confirm: "huddle-open", error: "A meeting is open." }, 409);
  expect(sent.map((s) => s.body)).toEqual([{ status: "ready", sawStatus: "planning" }, { status: "ready", sawStatus: "planning", confirmParallel: true }]);
  expect(buttons(/^Starting…/)[0].disabled).toBe(true);
});
