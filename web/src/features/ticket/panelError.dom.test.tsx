// The red box in the open ticket goes away once the ticket starts, or, for "The board isn't answering.", once it answers again; at no other change. The real panel, without the chat.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import type { Profile, Status, Ticket } from "../../lib/api";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, EventSource: class { close() {} addEventListener() {} } });
afterAll(() => GlobalRegistrator.unregister());
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
let fail: (words: string) => void = () => {};
mock.module("../chat/Chat", () => ({ Chat: ({ onError }: { onError: (m: string) => void }) => { fail = onError; return null; }, AiNote: () => null }));
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { TicketDrawer } = await import("./TicketDrawer");
const { boardDown, NO_ANSWER } = await import("../../lib/boardDown");
const { Toaster, dismissToast } = await import("../../components/toast");
globalThis.fetch = (async () => new Response("", { status: 404 })) as unknown as typeof fetch;

let root: ReturnType<typeof createRoot>;
beforeEach(() => { root = createRoot(document.body.appendChild(document.createElement("div"))); });
afterEach(async () => { await act(async () => root.unmount()); document.body.innerHTML = ""; localStorage.clear(); });
const at = "2026-12-01T00:00:00.000Z";
async function be(status: Status) {
  const ticket = { id: "sample", teammate: "claude", title: "Opening hours", body: "b", status, tags: [], createdAt: at, updatedAt: at } as unknown as Ticket;
  await act(async () => root.render(createElement(TicketDrawer, { profile: { slug: "sample", provider: "claude" } as Profile, ticket, tickets: [ticket], onOpenTicket() {}, onClose() {} } as never)));
}
const box = () => document.querySelector(".panel-error span")?.textContent ?? null;
const refuse = (words: string) => act(async () => fail(words));

for (const [from, to] of [["planning", "ready"], ["backlog", "ready"], ["planning", "in_progress"], ["backlog", "in_progress"]] as const) {
  test(`refused in ${from}, then started (${to}): the box is gone`, async () => {
    await be(from);
    await refuse("Still in Planning");
    expect(box()).toBe("Still in Planning");
    await be(from);
    expect(box()).toBe("Still in Planning");
    await be(to);
    expect(box()).toBeNull();
    // A new error after the start shows.
    await refuse("Couldn't stop it");
    expect(box()).toBe("Couldn't stop it");
  });
}

test("an error stays while the ticket goes on: a slot comes free, a run ends, it is marked done, or it goes to Planning", async () => {
  for (const [from, to] of [["ready", "in_progress"], ["in_progress", "review"], ["review", "done"], ["review", "in_progress"], ["backlog", "planning"], ["planning", "review"]] as const) {
    await be(from);
    await refuse(`${from} ${to}`);
    await be(to);
    expect(box()).toBe(`${from} ${to}`);
  }
});

const BACK = "The board is back. Check if your last press worked.";
const says = () => [...document.querySelectorAll(".toast:not(.leaving) .toast-text")].map((t) => t.textContent);
async function withToasts(run: () => Promise<void>) {
  const host = document.body.appendChild(document.createElement("div"));
  const toasts = createRoot(host);
  await act(async () => toasts.render(createElement(Toaster)));
  // The board's own small check gets no answer here, so it stays "away" until the test says it is back.
  const was = globalThis.fetch;
  globalThis.fetch = (async () => { throw new TypeError("Failed to fetch"); }) as unknown as typeof fetch;
  try {
    await be("review");
    await run();
  } finally {
    await act(async () => { boardDown.answered(); });
    globalThis.fetch = was;
    for (const t of document.querySelectorAll<HTMLElement>(".toast")) await act(async () => dismissToast(Number(t.dataset.id)));
    await act(async () => toasts.unmount());
  }
}

test("the board isn't answering: the box goes when it is back, and one message says to check the last press", () => withToasts(async () => {
  await act(async () => { boardDown.suspect(); });
  await refuse(NO_ANSWER);
  expect(box()).toBe(NO_ANSWER);
  expect(says()).toEqual([]);
  await act(async () => { boardDown.answered(); });
  expect(box()).toBeNull();
  expect(says()).toEqual([BACK]);
  expect(document.querySelector(".toast.error")).toBeNull();
}));

test("another error stays when the board is back", () => withToasts(async () => {
  for (const words of ["Still in Planning", `Couldn't stop it: ${NO_ANSWER}`]) {
    await act(async () => { boardDown.suspect(); });
    await refuse(words);
    await act(async () => { boardDown.answered(); });
    expect(box()).toBe(words);
  }
  expect(says()).toEqual([]);
}));

test("back while the page is hidden: the box waits until the user looks", () => withToasts(async () => {
  let hidden = true;
  Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
  try {
    await act(async () => { boardDown.suspect(); });
    await refuse(NO_ANSWER);
    await act(async () => { boardDown.answered(); });
    expect(box()).toBe(NO_ANSWER);
    expect(says()).toEqual([]);
    hidden = false;
    // Back on the page, the board is asked again first: this time it answers.
    globalThis.fetch = (async () => Response.json({})) as unknown as typeof fetch;
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    await act(() => Bun.sleep(20));
    expect(box()).toBeNull();
    expect(says()).toEqual([BACK]);
  } finally {
    delete (document as { hidden?: boolean }).hidden;
  }
}));
