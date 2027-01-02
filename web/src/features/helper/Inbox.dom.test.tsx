import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { InboxList } = await import("./Inbox");
import type { InboxItem } from "../../lib/api";
import { LEAVE_MS, SETTLE_MS } from "../../hooks/useSafeClear";
import { until } from "../../lib/pageWait";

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
    const morning = expect.stringMatching(/^Snooze until (tomorrow 9:00|9:00 today)$/);
    // The last ⋯ is the touch one; the first, beside the Snooze button on a computer, leaves out what has a button there.
    expect(labels).toEqual(["Mark done", "Snooze for an hour", morning, "Snooze for a day", "Snooze for a week", "Snooze until I unsnooze", "Tracking only"]);
    act(() => more.click());
    const wide = host.querySelector<HTMLButtonElement>(".row-more-btn")!;
    act(() => wide.click());
    expect([...document.querySelectorAll(".row-more-menu .menu-label")].map((l) => l.firstChild!.textContent))
      .toEqual(["Snooze for an hour", morning, "Snooze for a week", "Snooze until I unsnooze", "Tracking only"]);
    expect([...wide.closest(".inbox-secondary")!.querySelectorAll(":scope > .btn")].map((b) => b.textContent)).toEqual(["Mark done", "Snooze"]);
    act(() => wide.click());
    act(() => more.click());
    const track = [...document.querySelectorAll<HTMLButtonElement>(".row-more-menu .menu-item")].pop()!;
    expect(track.textContent).toContain("Keep it on the board, quiet until it asks something new");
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

test("held d and s clear one row, and one press on the Older row snoozes it once; the arrows repeat", async () => {
  const did: string[] = [], lengths: unknown[] = [];
  const old = "2026-01-01T08:00:00.000Z";
  const item = (id: string, since = new Date().toISOString()) => ({ profile: "p", profileName: "P", id, title: id, status: "review", attention: { kind: "review", label: "Ready for review", since } }) as unknown as InboxItem;
  let items = [item("t_1"), item("t_2"), item("t_3"), item("t_4"), item("t_5", old), item("t_6", old)];
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const gone = (word: string) => (i: InboxItem) => { did.push(`${word} ${i.id}`); items = items.filter((x) => x.id !== i.id); draw(); };
  const draw = () => root.render(createElement(InboxList, {
    inboxState: "ready", retryInbox: () => {}, items, onPick: () => {}, onMarkDone: gone("done"), onSnooze: (i: InboxItem, _on: boolean, len = "day") => { lengths.push(len); gone("snooze")(i); }, onSnoozeAll: (all: InboxItem[]) => did.push(`all ${all.length}`),
  } as any));
  const key = (k: string, repeat = false) => document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: k, repeat, bubbles: true, cancelable: true }));
  const hold = async (k: string) => {
    const row = document.activeElement!;
    key(k);
    key(k, true);
    if (row.hasAttribute("data-entry")) {
      // Repeat on the next row once the click guard can no longer hide a second clear.
      const unlocked = Date.now() + LEAVE_MS + SETTLE_MS;
      await until(() => !row.isConnected && document.activeElement?.matches("[data-entry]") && Date.now() >= unlocked);
    }
    // Flush this repeat separately so even a second clear still animating fails the test.
    act(() => { expect(key(k, true)).toBe(false); });
    expect(host.querySelector(".inbox-entry.leaving")).toBeNull();
  };
  // As in the app: what a cleared row changes is drawn at once, not at the end of an act().
  const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  env.IS_REACT_ACT_ENVIRONMENT = false;
  try {
    draw();
    (await until(() => host.querySelector<HTMLButtonElement>("[data-entry]"))).focus();
    await hold("d");
    expect(did).toHaveLength(1);
    await hold("s");
    expect(did.map((d) => d.split(" ")[0])).toEqual(["done", "snooze"]);
    expect(lengths).toEqual(["day"]);
    const before = document.activeElement;
    key("ArrowDown", true);
    expect(document.activeElement === before).toBe(false);
    host.querySelector<HTMLButtonElement>("[data-older]")!.focus();
    await hold("s");
    expect(did.slice(2)).toEqual(["all 2"]);
  } finally {
    root.unmount();
    env.IS_REACT_ACT_ENVIRONMENT = true;
    host.remove();
  }
});

test("the snoozed title and Unsnooze share one row face without swipe actions", () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const snoozed = [{ profile: "p", id: "t", title: "Bags", attention: { kind: "review", label: "Review" }, snoozedUntil: new Date(Date.now() + 60000).toISOString() }];
  act(() => root.render(createElement(InboxList, { inboxState: "ready", items: [], snoozed } as any)));
  try {
    act(() => host.querySelector<HTMLButtonElement>(".inbox-snoozed-toggle")!.click());
    const row = host.querySelector(".inbox-entry.snoozed")!;
    expect(row.querySelector(".swipe-face > .inbox-item + .inbox-actions")?.textContent).toBe("Unsnooze");
    expect(row.querySelector(".swipe-row")).toBeNull();
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});
