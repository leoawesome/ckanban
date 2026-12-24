// The red box in the open ticket goes away once the ticket starts, and at no other change. The real panel, without the chat.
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
