import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());
globalThis.fetch = (async () => Response.json({})) as unknown as typeof fetch;
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { InboxPage } = await import("./InboxPage");
const { inboxRows } = await import("./inboxRows");

test("an urgent card says what is asked and has its ticket's Mark done and Snooze; a row drops a repeated summary", async () => {
  const at = new Date().toISOString();
  const items = [
    { profile: "p", profileName: "P", id: "t_1", title: "Mantin kitchen", ask: "Shall I send the price?", attention: { kind: "reply", label: "New reply", since: at } },
    { profile: "p", profileName: "P", id: "t_2", title: "Quotation", ask: "Try this: Open the page", attention: { kind: "review", label: "Ready for review", since: at } },
  ] as any[];
  const view = { open: 1, handled: [], waiting: [{ id: "a", board: "p", boardName: "P", ticketId: "t_1", key: "p/t_1", tickets: 1, oneLine: "Mantin replied", at, reminders: 1 }] } as any;
  const did: string[] = [];
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const status = { on: true, line: "", lines: { "p/t_1": "Urgent: told your phone 0:56, next reminder 1:26", "p/t_2": "In the 7:00 summary: Ready for review" } };
  act(() => root.render(createElement(InboxPage, {
    items, rows: inboxRows(items, [], view.waiting), alerts: { view, error: null, load: () => {} }, inboxState: "ready", retryInbox: () => {},
    helper: { status, onShouldHavePinged: () => {}, onNoticeSeen: () => {} },
    onPick: () => {}, onMarkDone: (i: any) => did.push(`done ${i.id}`), onSnooze: (i: any) => did.push(`snooze ${i.id}`), onSnoozeAll: () => {}, onSetupPush: () => {},
  } as any)));
  try {
    const card = host.querySelector(".alert-card")!;
    expect(card.querySelector(".alert-ask")!.textContent).toBe("Shall I send the price?");
    expect(card.querySelector(".alert-meta")!.textContent).toContain("Told your phone 0:56, next reminder 1:26");
    expect(card.textContent).not.toContain("reminded");
    expect([...host.querySelectorAll(".inbox-title")].map((e) => e.textContent)).toEqual(["Quotation"]);
    expect(host.querySelector(".inbox-why")!.textContent).toBe("Ready for review · just now");
    // What to try is one line of its own, said once, and brief on a phone; a question isn't.
    expect(host.querySelector(".inbox-ask.brief")!.textContent).toBe("Try this: Open the page");
    expect(host.textContent!.split("Open the page")).toHaveLength(2);
    expect(card.querySelector(".alert-ask")!.className).toBe("alert-ask");
    const wait = () => act(() => new Promise((r) => setTimeout(r, 500)));
    act(() => card.querySelector<HTMLButtonElement>(".alert-more-btn")!.click());
    expect([...card.querySelectorAll(".menu-item .menu-label")].map((e) => e.firstChild!.textContent)).toEqual(["Mark done", "Snooze", "Stop reminders", "Not urgent", "Details"]);
    act(() => card.querySelector<HTMLButtonElement>(".menu-item")!.click());
    await wait();
    act(() => { card.querySelector(".alert-open")!.dispatchEvent(new KeyboardEvent("keydown", { key: "s", bubbles: true })); });
    await wait();
    expect(did).toEqual(["done t_1", "snooze t_1"]);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});
