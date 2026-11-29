import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { asOpenedHistory, asksNight, groupByDay, openedLine, isHeldLine, levelLabel, levelTone, messageHash, messagesRoute, nightQuestion, sendTrail, type Message } from "./helperText";

const msg = (over: Partial<Message>): Message => ({
  id: "m_1", at: "2026-11-09T14:10:00", level: "urgent", oneLine: "Stop the old webhook?", text: "full", why: null, items: [], sends: [], readAt: null, ...over,
});

test("message pages live under #/~messages, apart from board slugs", () => {
  expect(messagesRoute("#/~messages")).toEqual({ id: null });
  expect(messagesRoute("#/~messages/")).toEqual({ id: null });
  expect(messagesRoute("#/~messages/m_abc")).toEqual({ id: "m_abc" });
  expect(messagesRoute(messageHash("m a/b"))).toEqual({ id: "m a/b" });
  expect(messagesRoute("#/kanban")).toBeNull();
  expect(messagesRoute("#/kanban/t_1")).toBeNull();
  expect(messagesRoute("#/~messagesx")).toBeNull();
  expect(messagesRoute("")).toBeNull();
});

test("history groups newest first by day: Today, Yesterday, then dates", () => {
  const now = new Date(2026, 10, 9, 15, 0).getTime();
  const list = [
    msg({ id: "a", at: new Date(2026, 10, 9, 14, 30).toISOString() }),
    msg({ id: "b", at: new Date(2026, 10, 9, 9, 2).toISOString() }),
    msg({ id: "c", at: new Date(2026, 10, 8, 16, 0).toISOString() }),
    msg({ id: "d", at: new Date(2026, 10, 3, 8, 0).toISOString() }),
  ];
  const g = groupByDay(list, now);
  expect(g.map((x) => x.day).slice(0, 2)).toEqual(["Today", "Yesterday"]);
  expect(g.map((x) => x.messages.map((m) => m.id))).toEqual([["a", "b"], ["c"], ["d"]]);
});

test("badges name each kind of message in plain words", () => {
  expect(levelLabel("urgent")).toBe("Urgent");
  expect(levelLabel("summary")).toBe("Summary");
  expect(levelLabel("hello")).toBe("Hello");
  expect(levelLabel("summary", true)).toBe("Kept quiet");
  expect(levelTone("reminder")).toBe("urgent");
  expect(levelTone("digest")).toBe("sum");
  expect(levelTone("urgent", true)).toBe("warn");
});

test("the trail lists each channel and when it was opened, without repeats", () => {
  const m = msg({
    sends: [
      { channel: "push", at: "2026-11-09T14:10:00", ok: true, devices: 1 },
      { channel: "telegram", at: "2026-11-09T14:15:00", ok: false, error: "x" },
    ],
    readAt: "2026-11-09T14:17:00",
  });
  const t = sendTrail(m);
  expect(t).toMatch(/^Phone .+ · Telegram .+ \(failed\) · opened .+$/);
  expect(t).not.toMatch(/push|webhook/);
});

test("Should have pinged me only on items the helper held for a summary", () => {
  expect(isHeldLine("Held for the 16:00 summary: small text change")).toBe(true);
  expect(isHeldLine("In the 16:00 summary: small text change")).toBe(true);
  // A told item's line has no colon after "summary": it went out, so no "Should have pinged me".
  expect(isHeldLine("In the 16:00 summary")).toBe(false);
  expect(isHeldLine("Urgent: Phone 14:10, Telegram 14:15")).toBe(false);
  expect(isHeldLine("With the helper: it looks within a minute or two")).toBe(false);
  expect(isHeldLine(undefined)).toBe(false);
});

test("helper screens use plain words: no watcher agent, no webhook outside the JSON option", () => {
  for (const f of ["chat/Messages.tsx", "helper/Inbox.tsx", "board/NowView.tsx", "helper/helper.ts"]) {
    const src = readFileSync(join(import.meta.dir, "..", f), "utf8");
    expect(src).not.toMatch(/watcher/i);
  }
  const settings = readFileSync(join(import.meta.dir, "NotificationsDialog.tsx"), "utf8");
  // Text the user reads (between > and <, or in quotes after label=/title=/placeholder=) never says webhook.
  const shown = [...settings.matchAll(/>([^<>{}]+)</g)].map((m) => m[1]).join(" ");
  expect(shown).not.toMatch(/webhook|watcher/i);
});

test("the night question on a message page: only while the user hasn't chosen; practice alerts badge as Practice", () => {
  const night = { start: "22:00", end: "07:00" };
  // The server is the Rust binary now; this is the question the Bun server asked (src/helper/settings.ts).
  expect(nightQuestion(night)).toBe("Should urgent alerts wake you at night (22:00-07:00)? I'd only do it when harm keeps growing, like customers billed twice.");
  expect(asksNight({ nightAsk: true }, null)).toBe(true);
  expect(asksNight({ nightAsk: true }, false)).toBe(false);
  expect(asksNight({ heldOvernight: "Held overnight: Billing, marked urgent 22:35" }, null)).toBe(true);
  expect(asksNight({ practice: true }, null)).toBe(false);
  expect(asksNight({ practice: true, tapped: { how: "got-it", at: "x" } }, null)).toBe(true);
  expect(asksNight({}, null)).toBe(false);
  expect(levelLabel("test", false, true)).toBe("Practice");
  expect(levelTone("test", false, true)).toBe("urgent");
});

test("an alert settled by opening its ticket says when, and its reminder text reads as history", () => {
  const item = { board: "b", boardName: "B", ticketId: "t_1", title: "T", key: "b/t_1|q", question: "" };
  const time = (iso: string) => iso.slice(11, 16);
  const seen = msg({ level: "reminder", items: [item], itemState: { "b/t_1|q": { state: "answered", how: "seen", at: "2026-11-29T11:52:00" } } });
  expect(openedLine(seen, time)).toBe("You opened the ticket at 11:52. No more reminders.");
  // openedAt wins over at when the server sends both.
  expect(openedLine({ ...seen, itemState: { "b/t_1|q": { state: "answered", how: "seen", at: "2026-11-29T12:00:00", openedAt: "2026-11-29T11:50:00" } } }, time)).toContain("at 11:50.");
  expect(openedLine({ ...seen, itemState: { "b/t_1|q": { state: "open" } } }, time)).toBeNull();
  expect(openedLine({ ...seen, itemState: { "b/t_1|q": { state: "answered", how: "answered", at: "2026-11-29T11:52:00" } } }, time)).toBeNull();
  expect(openedLine({ ...seen, itemState: undefined }, time)).toBeNull();
  const two = msg({ items: [item, { ...item, ticketId: "t_2", key: "b/t_2|q" }], itemState: {
    "b/t_1|q": { state: "answered", how: "seen", at: "2026-11-29T11:52:00" }, "b/t_2|q": { state: "answered", how: "seen", at: "2026-11-29T11:58:00" },
  } });
  expect(openedLine(two, time)).toBe("You opened the tickets at 11:58. No more reminders.");
  // Two waits of the same ticket in one alert: still "the ticket".
  const sameTicket = msg({ items: [item, { ...item, key: "b/t_1|review" }], itemState: {
    "b/t_1|q": { state: "answered", how: "seen", at: "2026-11-29T13:10:00" }, "b/t_1|review": { state: "answered", how: "seen", at: "2026-11-29T13:16:00" },
  } });
  expect(openedLine(sameTicket, time)).toBe("You opened the ticket at 13:16. No more reminders.");
  expect(asOpenedHistory("Reminder 1 of 2, not opened yet.\n\nBody text\n\nNext reminder on Phone at 12:01, until 13:00 at most."))
    .toBe("Reminder 1 of 2, sent before you opened it.\n\nBody text");
  expect(asOpenedHistory("Reminder 1 of 1, not opened yet.\n\nBody\n\nThis is the last reminder.")).toBe("Reminder 1 of 1, sent before you opened it.\n\nBody");
  expect(asOpenedHistory("Plain urgent text")).toBe("Plain urgent text");
});
