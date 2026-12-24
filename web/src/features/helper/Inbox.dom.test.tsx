import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { InboxList } = await import("./Inbox");
import type { InboxItem } from "../../lib/api";

test("a Need me row's ⋯ offers Tracking only below the Snooze items, and it clears the row", async () => {
  const tracked: string[] = [];
  const item = { profile: "p", profileName: "P", id: "t_1", title: "Quote #1042", status: "review", attention: { kind: "questions", label: "Answer 1 question", since: new Date().toISOString() } } as unknown as InboxItem;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  act(() => root.render(createElement(InboxList, {
    inboxState: "ready", retryInbox: () => {}, items: [item], onPick: () => {}, onMarkDone: () => {}, onSnooze: () => {}, onSnoozeAll: () => {},
    onTrack: (i: InboxItem) => tracked.push(i.id),
  } as any)));
  try {
    const more = [...host.querySelectorAll<HTMLButtonElement>(".row-more-btn")].pop()!;
    act(() => more.click());
    const labels = [...document.querySelectorAll(".row-more-menu .menu-label")].map((l) => l.firstChild!.textContent);
    expect(labels.slice(-3)).toEqual(["Snooze for a week", "Snooze until I unsnooze", "Tracking only"]);
    const track = [...document.querySelectorAll<HTMLButtonElement>(".row-more-menu .menu-item")].pop()!;
    expect(track.textContent).toContain("Keep it on the board, stop asking until I turn it off");
    expect(track.previousElementSibling?.getAttribute("role")).toBe("separator");
    await act(async () => { track.click(); await new Promise((r) => setTimeout(r, 400)); });
    expect(tracked).toEqual(["t_1"]);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

test("the Inbox shows the notice about alerts only when the board says so", () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const text = (notice: boolean) => {
    act(() => root.render(createElement(InboxList, {
      inboxState: "ready", retryInbox: () => {}, items: [], onPick: () => {}, onMarkDone: () => {}, onSnooze: () => {}, onSnoozeAll: () => {},
      helper: { status: { on: true, by: { name: "claude", label: "claude" }, notice: true, line: "", night: { start: "23:00", end: "07:00" }, lines: {}, lineMsg: {} }, notice, onShouldHavePinged() {}, onNoticeSeen() {} },
    } as any)));
    return host.querySelector(".inbox-notice > span")?.textContent ?? null;
  };
  try {
    expect(text(false)).toBeNull();
    expect(text(true)).toStartWith("@claude tells you when something needs you. Urgent things come at once, the rest in a summary.");
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});
