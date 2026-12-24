// A failed run in the open ticket: the reason once, and one "Try again" that sends once. The real panel with the real chat.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import type { Profile, Ticket } from "../../lib/api";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, EventSource: class { close() {} addEventListener() {} } });
afterAll(() => GlobalRegistrator.unregister());
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { TicketDrawer } = await import("./TicketDrawer");
const { ErrorTurn } = await import("../chat/ConvTurn");
const { RETRY } = await import("../chat/ChatParts");

const at = "2026-12-01T00:00:00.000Z";
const RAW = "API Error: 400 {\"type\":\"error\",\"error\":{\"message\":\"bad field\"}}";
const failed = { id: "sample", teammate: "claude", title: "Opening hours", body: "b", status: "review", tags: [], createdAt: at, updatedAt: at, sessionId: "s1",
  outcome: "failed", error: "boom: something failed\n  at x", desk: { who: "claude", state: "need" }, attention: { kind: "failed", label: "Run failed", since: at } };
const entries = [{ role: "user", kind: "text", uuid: "u1", text: "Change the hours", at }];
let sent: string[] = [];
let answer: (r: Response) => void = () => {};
let now: object = failed;
globalThis.fetch = (async (url: string, init?: RequestInit) => {
  if (init?.method === "POST" && url.endsWith("/chat")) {
    sent.push(JSON.parse(String(init.body)).text);
    return new Promise<Response>((yes) => { answer = yes; });
  }
  if (url.endsWith("/tickets/sample")) return Response.json(now);
  if (!url.includes("/conversation")) return new Response("", { status: 404 });
  return Response.json({ runs: [], files: [], options: [], start: 0, total: 1, entries });
}) as unknown as typeof fetch;

let root: ReturnType<typeof createRoot>;
beforeEach(() => { sent = []; root = createRoot(document.body.appendChild(document.createElement("div"))); });
afterEach(async () => { await act(async () => root.unmount()); document.body.innerHTML = ""; localStorage.clear(); });
async function open(width: number, more: object = {}) {
  (window as unknown as { happyDOM: { setViewport(v: object): void } }).happyDOM.setViewport({ width, height: 844 });
  now = { ...failed, ...more };
  const ticket = now as unknown as Ticket;
  await act(async () => root.render(createElement(TicketDrawer, { profile: { slug: "sample", provider: "claude" } as Profile, ticket, tickets: [ticket], onOpenTicket() {}, onClose() {} })));
  await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
}
const all = (word: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].filter((b) => b.textContent === word);
const times = (words: string) => document.body.textContent!.split(words).length - 1;

for (const [width, place] of [[1280, ".error-line"], [390, ".turn-bar"]] as const) {
  test(`${width}: the reason once, one Try again, and a second tap while it goes out sends nothing`, async () => {
    await open(width);
    expect(times("boom: something failed")).toBe(1);
    expect(times("got stuck")).toBe(0);
    expect(times("The run stopped with an error")).toBe(0);
    expect(all("Retry")).toHaveLength(0);
    expect(all("Details").length).toBeGreaterThan(0);
    const again = all("Try again");
    expect(again).toHaveLength(1);
    expect(again[0].closest(place)).not.toBeNull();
    act(() => { again[0].click(); again[0].click(); });
    expect(all("Try again")[0].disabled).toBe(true);
    await act(async () => all("Try again")[0].click());
    expect(sent).toEqual([RETRY]);
    // The board has it but the run hasn't started here yet: still off.
    await act(async () => answer(Response.json(now, { status: 202 })));
    expect(all("Try again")[0]?.disabled ?? true).toBe(true);
  });
}

test("a try that didn't go out can be tapped again", async () => {
  await open(1280);
  await act(async () => all("Try again")[0].click());
  await act(async () => answer(Response.json({ error: "The ticket is stopping." }, { status: 409 })));
  expect(all("Try again")[0].disabled).toBe(false);
});

test("a raw technical error is one plain sentence, the original under Details", async () => {
  await open(1280, { error: RAW });
  expect(document.querySelector(".error-line")!.textContent).toContain("The AI's service refused the request (error 400).");
  expect(times("invalid") + times("bad field")).toBe(0);
  await act(async () => document.querySelector<HTMLButtonElement>(".error-line [aria-expanded]")!.click());
  expect(document.querySelector(".error-details")!.textContent).toBe(RAW);
});

test("key A shows the place and starts nothing, nor leaves the keyboard on Try again", async () => {
  await open(1280);
  await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true })); await new Promise((r) => setTimeout(r, 60)); });
  expect(sent).toEqual([]);
  expect(document.activeElement?.textContent).not.toBe("Try again");
});

test("a failed task under a main ticket, a limit and a recovery stay as they were", async () => {
  const task = { outcome: "done", error: null, main: true, attention: { kind: "failed", label: "Cart failed: boom", since: at, step: "failed", stepId: "t_2" } };
  await open(1280, task);
  expect(all("Try again")).toHaveLength(0);
  expect(all("See what went wrong").length).toBeGreaterThan(0);
  await open(390, task);
  expect(all("Try again")).toHaveLength(0);
  expect(document.querySelector(".turn-bar button")!.textContent).toBe("See what went wrong");
  for (const more of [{ outcome: "limit", error: "You've hit your limit", attention: { kind: "limit", label: "Limit hit", since: at } }, { error: "No conversation found with session ID: 1", recovery: "session_missing" }]) {
    await open(1280, more);
    expect(all("Try again")).toHaveLength(0);
    expect(document.querySelector(".error-line")).toBeNull();
  }
});

test("a quick chat keeps its own error line", async () => {
  let n = 0;
  await act(async () => root.render(createElement(ErrorTurn, { error: RAW, onRetry: () => n++ })));
  expect(document.querySelector(".error-line")!.textContent).toBe(`The run stopped with an error: ${RAW}RetryDetails`);
  all("Retry")[0].click();
  expect(n).toBe(1);
});
