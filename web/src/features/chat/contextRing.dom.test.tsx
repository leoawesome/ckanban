// The Context ring in the message box: on a computer in both chats, on a phone never, where ⋯ > Context opens the panel.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, test } from "bun:test";
import type { Profile, Ticket } from "../../lib/api";
import { settled, until } from "../../lib/pageWait";

GlobalRegistrator.register({ url: "http://localhost:4000/#/b" });
afterAll(() => GlobalRegistrator.unregister());
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
Object.assign(globalThis, { EventSource: class extends EventTarget { close() {} } });
const at = new Date().toISOString();
const full = {
  state: "idle", error: null,
  result: { checkedAt: at, report: { model: null, used: 164_000, window: 200_000, percent: 82, categories: [], mcpServers: [], builtinTools: [], memoryFiles: [], skills: [] } },
};
let chat: object;
globalThis.fetch = (async (input: unknown) => {
  const url = String(input);
  if (url.endsWith("/context")) return Response.json(full);
  if (url.includes("/chats?")) return Response.json({ chats: [chat], next: null });
  return url.match(/\/files|\/outputs/) ? Response.json([]) : url.includes("/status") ? Response.json(null)
    : Response.json({ runs: [], files: [], options: [], start: 0, entries: [] });
}) as unknown as typeof fetch;

const { createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { Chat } = await import("./Chat");
const { QuickChatPane, writeSelected } = await import("../quickchat/QuickChat");

const width = (px: number) => (window as unknown as { happyDOM: { setViewport(v: object): void } }).happyDOM.setViewport({ width: px, height: 800 });
const ring = () => document.querySelector<HTMLButtonElement>(".ctx-chip");
const panel = () => document.querySelector(".ctx-pop");
const byLabel = (label: string) => document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
const rows = () => [...document.querySelectorAll<HTMLButtonElement>(".sheet-item, .menu-item")];
const row = (label: string) => rows().find((b) => b.textContent!.startsWith(label));
let root: ReturnType<typeof createRoot>;
const show = (el: any) => {
  root ??= createRoot(document.body.appendChild(document.createElement("div")));
  root.render(el);
};
afterEach(async () => { root.render(null); await settled(); });

const ticket = { id: "t_1", title: "Import", status: "review", sessionId: "s", body: "" } as unknown as Ticket;
const ticketChat = (contextRequest = 0) => show(createElement(Chat, { slug: "b", ticket, tickets: [ticket], onOpenTicket() {}, onError() {}, contextRequest }));
const quickChat = async (phone: boolean, more: { ai?: object; chat?: object } = {}) => {
  chat = { id: "c1", title: "Plan", face: "teammate:pip", createdAt: at, updatedAt: at, started: true, ...more.chat };
  localStorage.clear();
  writeSelected("b", "teammate:pip", "c1");
  show(createElement(QuickChatPane, {
    key: Math.random(), profile: { slug: "b" } as Profile, phone, ai: "teammate:pip", onSwitchAi() {}, onChoose() {}, onOpenTicket() {},
    ais: [{ id: "teammate:pip", name: "Pip", teammate: "pip", kind: "claude", ...more.ai }] as any,
  }));
  await until(() => document.querySelector(".qc-title")?.textContent === "Plan");
  await settled();
};

test("a computer shows the ring in both chats, and it opens the panel", async () => {
  width(1280);
  for (const open of [async () => ticketChat(), () => quickChat(false)]) {
    await open();
    await until(() => ring()?.getAttribute("aria-label")?.includes("82%"));
    ring()!.click();
    await until(() => panel()?.textContent!.includes("82% used"));
    root.render(null);
    await settled();
  }
  await quickChat(false);
  byLabel("Chat actions").click();
  await until(() => row("Rename chat"));
  expect(row("Context")).toBeUndefined();
});

test("a phone's ticket chat has no ring at 82%, and a request opens the panel", async () => {
  width(390);
  ticketChat();
  await until(() => document.querySelector(".ctx"));
  await settled();
  expect(ring()).toBeNull();
  ticketChat(Date.now());
  await until(() => panel()?.textContent!.includes("82% used"));
  expect(ring()).toBeNull();
});

test("on a phone the old-chat line in + still opens the panel", async () => {
  width(390);
  const cache = { tokens: 164_000, at: new Date(Date.now() - 7_200_000).toISOString(), ttl: "1h", model: "m", costUsd: 1 };
  const old = { ...ticket, session: { cache } } as unknown as Ticket;
  show(createElement(Chat, { slug: "b", ticket: old, tickets: [old], onOpenTicket() {}, onError() {} }));
  await until(() => byLabel("Add a photo, file, mention, snippet or skill"));
  byLabel("Add a photo, file, mention, snippet or skill").click();
  (await until(() => row("Old chat"))).click();
  await until(() => panel()?.textContent!.includes("82% used"));
  expect(ring()).toBeNull();
});

test("a phone's quick chat has no ring, and Context in ⋯ shows the share and opens the panel", async () => {
  width(390);
  await quickChat(true);
  expect(ring()).toBeNull();
  byLabel("Chat actions").click();
  await until(() => row("Context")?.textContent === "Context82%");
  row("Context")!.click();
  await until(() => panel()?.textContent!.includes("82% used"));
  expect(ring()).toBeNull();
});

test("a phone's quick chat leaves Context out where the panel can't open", async () => {
  width(390);
  for (const more of [{ ai: { kind: "codex" } }, { chat: { ticketId: "t_1" } }]) {
    await quickChat(true, more);
    byLabel("Chat actions").click();
    await until(() => row("Rename chat"));
    expect(row("Context")).toBeUndefined();
    root.render(null);
    await settled();
  }
});
