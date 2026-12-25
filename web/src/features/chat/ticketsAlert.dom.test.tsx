// An alert about several tickets: the tickets come first, nothing stands twice, Stop reminders and Not urgent are in ⋯.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/#/demo" });
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, EventSource: class { addEventListener() {} close() {} }, BroadcastChannel: undefined });
afterAll(() => GlobalRegistrator.unregister());
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { helperApi } = await import("../helper/helper");
const { MessagePage } = await import("./Messages");

const at = "2026-12-24T01:00:00.000Z";
const NEXT = "Next: I'll remind you on phone at 7:50, until 8:40 at most, unless you open it.";
const WHY = "Customers wait while nobody answers.";
const items = [
  { key: "a", board: "west", boardName: "West", ticketId: "t_1", title: "Payments fail", question: "Which provider?\n\nThe old or the new one?" },
  { key: "b", board: "west", boardName: "West", ticketId: "t_2", title: "Cart is empty", question: "Ready for review" },
];
/** As `send_urgent` writes it (helper/runner.rs). */
const textOf = (list: typeof items, oneLine: string, end = NEXT) => [oneLine, `Why: ${WHY}`,
  ...list.map((i) => `${i.title} (${i.boardName})\n${i.question}\nhttp://mac.ts.net/#/west/${i.ticketId}`), end].join("\n\n");
const open = { state: "open" };
const alertOf = (extra: object = {}, list = items) => ({
  id: "m_1", at, level: "urgent", oneLine: "Customers can't pay", text: textOf(list, "Customers can't pay"), why: WHY, items: list, sends: [], readAt: at,
  itemState: Object.fromEntries(list.map((i) => [i.key, open])), ...extra,
});
let host: HTMLElement;
let root: ReturnType<typeof createRoot>;
const names = (within: string) => [...host.querySelectorAll<HTMLButtonElement>(`${within} button`)].map((b) => (b.getAttribute("aria-label") || b.textContent)!.split("Seen")[0]);
const click = (el: Element | null | undefined) => act(async () => (el as HTMLElement).click());
const more = () => host.querySelector('[aria-label="More for this alert"]');
const text = () => host.querySelector(".messages-body")!.textContent!;
const times = (words: string) => text().split(words).length - 1;
/** Which part of the page comes before the other. */
const before = (a: string, b: string) => !!(host.querySelector(a)!.compareDocumentPosition(host.querySelector(b)!) & Node.DOCUMENT_POSITION_FOLLOWING);
async function show(m: object) {
  spyOn(helperApi, "message").mockResolvedValue(m as never);
  await act(async () => root.render(<MessagePage id="m_1" draft={{ current: { id: "", text: "" } }} onBack={() => {}} onOpenTicket={() => {}} />));
}
beforeEach(() => {
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  globalThis.fetch = (() => new Promise(() => {})) as unknown as typeof fetch;
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); mock.restore(); });

test("two tickets: title, one Next line, the tickets, then why; each thing once", async () => {
  await show(alertOf());
  expect(host.querySelector(".msg-next")?.textContent).toBe(NEXT);
  expect(host.querySelector(".msg-text")).toBeNull();
  for (const words of ["Customers can't pay", WHY, NEXT, "Payments fail", "The old or the new one?", "Cart is empty"]) expect([words, times(words)]).toEqual([words, 1]);
  expect(before(".msg-next", ".msg-ticket")).toBe(true);
  expect(before(".msg-ticket", ".msg-why")).toBe(true);
});

test("two tickets: no big buttons; ⋯ by the heading holds Stop reminders and Not urgent", async () => {
  await show(alertOf());
  expect(host.querySelector(".msg-actions")).toBeNull();
  expect(more()!.closest(".msg-tickets-head")?.textContent).toStartWith("Tickets · 2");
  await click(more());
  expect(names(".alert-menu")).toEqual(["Stop reminders", "Not urgent"]);
  const stop = spyOn(helperApi, "stop").mockResolvedValue({ message: alertOf({ tapped: { how: "got-it", at } }), unread: 0, text: "Stopped." } as never);
  await click(host.querySelector(".alert-menu button"));
  expect(stop).toHaveBeenCalledWith("m_1", "got-it");
  expect(more()).toBeNull();
  expect(host.querySelector(".msg-actions")?.textContent).toBe("Stopped.");
  // Nothing comes next any more.
  expect(host.querySelector(".msg-next")).toBeNull();
});

test("two tickets: the answer to Stop reminders shows when the alert goes on", async () => {
  await show(alertOf());
  spyOn(helperApi, "stop").mockResolvedValue({ message: alertOf(), unread: 1, text: "It could not be stopped." } as never);
  await click(more());
  await click(host.querySelector(".alert-menu button"));
  expect(host.querySelector(".msg-actions")?.textContent).toBe("It could not be stopped.");
  expect(more()).toBeTruthy();
});

test("one answered or removed of two keeps ⋯; with none left it goes, and so does the Next line", async () => {
  await show(alertOf({ itemState: { a: { state: "answered", at, how: "answered" }, b: open } }));
  expect(more()).toBeTruthy();
  await act(async () => root.render(null));
  await show(alertOf({ itemState: { a: { state: "removed" }, b: open } }));
  expect(names(".msg-ticket")).toEqual(["Open Cart is empty"]);
  expect(more()).toBeTruthy();
  await act(async () => root.render(null));
  await show(alertOf({ itemState: { a: { state: "removed" }, b: { state: "answered", at, how: "answered" } } }));
  expect(more()).toBeNull();
  expect(host.querySelector(".msg-next")).toBeNull();
});

test("a reminder about two tickets says which one it is and what comes next in one line", async () => {
  const body = textOf(items, "Customers can't pay", "Next reminder on phone at 8:10.");
  await show(alertOf({ level: "reminder", oneLine: "Reminder: Customers can't pay", text: `Reminder 1 of 2, not opened yet.\n\n${body}` }));
  expect(host.querySelector(".msg-next")?.textContent).toBe("Reminder 1 of 2, not opened yet. Next reminder on phone at 8:10.");
  expect(times("Customers can't pay")).toBe(1);
  expect(host.querySelector(".msg-text")).toBeNull();
});

test("a line of the text the page doesn't know stays", async () => {
  await show(alertOf({ text: textOf(items, "Customers can't pay", `Call the bank before noon.\n\n${NEXT}`) }));
  expect(host.querySelector(".msg-text")?.textContent).toBe("Call the bank before noon.");
});

test("one ticket keeps its buttons and its order, and loses only the repeated text", async () => {
  await show(alertOf({}, items.slice(0, 1)));
  expect(names(".msg-actions")).toEqual(["Open ticket", "More for this alert"]);
  expect(host.querySelectorAll('[aria-label="More for this alert"]').length).toBe(1);
  expect(host.querySelector(".msg-next")?.textContent).toBe(NEXT);
  expect(times(WHY)).toBe(1);
  expect(times("Payments fail")).toBe(1);
  expect(before(".msg-why", ".msg-ticket")).toBe(true);
});

test("the whole text stays: While you slept, a practice alert, an alert or a message without the alert's shape", async () => {
  const slept = "Held overnight: Payments fail, marked urgent 22:35";
  await show(alertOf({ heldOvernight: slept, text: `${slept}\n\n${textOf(items, "Customers can't pay")}` }));
  expect(host.querySelector(".msg-text")?.textContent).toContain("Cart is empty (West)");
  expect(host.querySelector(".msg-text")?.textContent).toContain(NEXT);
  expect(names(".msg-actions")).toEqual([]);
  await act(async () => root.render(null));
  await show(alertOf({ level: "test", practice: true, oneLine: "Practice alert", text: `Practice alert\n\nWhy: ${WHY}\n\n${NEXT}`, items: [], itemState: {} }));
  expect(host.querySelector(".msg-text")?.textContent).toBe(`Why: ${WHY}\n\n${NEXT}`);
  expect(names(".msg-actions")).toEqual(["Stop reminders", "Not urgent"]);
  await act(async () => root.render(null));
  await show(alertOf({ level: "direct", oneLine: "Ready for review: Cart is empty", text: `Cart is empty (West)\n\nReady for review\n\nWhy: ${WHY}` }, items.slice(1)));
  expect(host.querySelector(".msg-text")?.textContent).toBe(`Cart is empty (West)\n\nReady for review\n\nWhy: ${WHY}`);
  expect(names(".msg-actions")).toEqual([]);
});
