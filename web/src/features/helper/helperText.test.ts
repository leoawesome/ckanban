import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { alertMeta, alertTarget, asOpenedHistory, asksNight, handledWord, isSignInCard, tapWord, openedLine, isHeldLine, rowLine, levelLabel, levelTone, messageHash, messagesRoute, nightQuestion, waitedFor, whenLine, type Message } from "./helperText";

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

test("Alerts cards: how long it waited, the board and reminders in plain words", () => {
  const now = Date.parse("2026-12-06T10:00:00Z");
  const ago = (min: number) => new Date(now - min * 60_000).toISOString();
  expect(waitedFor(ago(0), now)).toBe("1 min");
  expect(waitedFor(ago(46), now)).toBe("46 min");
  expect(waitedFor(ago(125), now)).toBe("2 h 5 min");
  expect(waitedFor(ago(60 * 8 + 5), now)).toBe("8 h");
  expect(waitedFor(ago(60 * 24 * 3), now)).toBe("3 days");
  expect(alertMeta({ boardName: "fattinterior", tickets: 1, reminders: 2 })).toEqual({ where: "fattinterior", reminded: "reminded 2 times" });
  expect(alertMeta({ boardName: "fattinterior", tickets: 1, reminders: 1 })).toEqual({ where: "fattinterior", reminded: "reminded once" });
  // Several tickets: the server sends no board name.
  expect(alertMeta({ boardName: null, tickets: 3, reminders: 0 })).toEqual({ where: "3 tickets", reminded: null });
  expect(alertMeta({ boardName: null, tickets: 0, reminders: 0, practice: true })).toEqual({ where: null, reminded: null });
  // About no ticket ("Browser logged out"): just the wait and the reminders.
  expect(alertMeta({ boardName: null, tickets: 0, reminders: 3 })).toEqual({ where: null, reminded: "reminded 3 times" });
});

test("Alerts: handled rows say how each alert was settled; taps go to the ticket, else Details", () => {
  expect(handledWord("got-it")).toBe("You tapped Stop reminders");
  expect(handledWord("not-urgent")).toBe("You marked it not urgent");
  expect(handledWord("opened")).toBe("You opened the ticket");
  // A sign-in alert whose pause ended, or a ticket that stopped waiting: the same words as Details.
  expect(handledWord("stopped")).toBe("No longer waiting");
  expect(handledWord("stopped", true)).toBe("Practice ended");
  expect(handledWord("removed")).toBe("Ticket removed");
  expect(handledWord("expired")).toBe("Ended after a day");
  expect(handledWord("expired", true)).toBe("Practice ended");
  const th = (b: string, t: string) => `#/${b}/${t}`;
  expect(alertTarget({ id: "m 1", board: "fi", ticketId: "t_1" }, th, { read: true })).toBe("#/fi/t_1?read=m%201");
  expect(alertTarget({ id: "m1", board: "fi", ticketId: "t_1" }, th)).toBe("#/fi/t_1");
  expect(alertTarget({ id: "m1", board: null, ticketId: null }, th)).toBe(messageHash("m1"));
  expect(alertTarget({ id: "m1", board: "fi", ticketId: "t_1" }, th, { removed: true })).toBe(messageHash("m1"));
  const now = new Date(2026, 11, 6, 15, 0).getTime();
  expect(whenLine(new Date(2026, 11, 6, 10, 42).toISOString(), now)).not.toMatch(/^(Today|Yesterday|Sat)/);
  expect(whenLine(new Date(2026, 11, 5, 21, 10).toISOString(), now)).toMatch(/^Yesterday /);
  expect(whenLine(new Date(2026, 11, 4, 15, 31).toISOString(), now)).toMatch(/^Fri /);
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

test("Should have pinged me only on items the helper held for a summary", () => {
  expect(isHeldLine("Held for the 16:00 summary: small text change")).toBe(true);
  expect(isHeldLine("In the 16:00 summary: small text change")).toBe(true);
  // A told item's line has no colon after "summary": it went out, so no "Should have pinged me".
  expect(isHeldLine("In the 16:00 summary")).toBe(false);
  expect(isHeldLine("Urgent: Phone 14:10, ntfy 14:15")).toBe(false);
  expect(rowLine("Urgent: told your phone 0:56, next reminder 1:26", [])).toBe("Told your phone 0:56, next reminder 1:26");
  expect(rowLine("In the 7:00 summary: Ready for review", ["Ready for review"])).toBeUndefined();
  expect(rowLine("In the 7:00 summary: Which logo should go on…", ["Needs your answer", "Which logo should go on the bags?"])).toBeUndefined();
  expect(rowLine("In the 7:00 summary: What may I delete?", ["Answer 1 question", undefined])).toBe("In the 7:00 summary: What may I delete?");
  expect(rowLine("In the 7:00 summary", ["Ready for review"])).toBe("In the 7:00 summary");
  expect(isHeldLine("With the helper: it looks within a minute or two")).toBe(false);
  expect(isHeldLine(undefined)).toBe(false);
});

test("helper screens use plain words: no watcher agent, no webhook outside the JSON option", () => {
  for (const f of ["chat/Messages.tsx", "chat/Alerts.tsx", "helper/Inbox.tsx", "helper/AlertsBell.tsx", "helper/helper.ts"]) {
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

test("a sign-in alert card: signIn on the card or a |signin key, always about one ticket; Stop reminders is the tap word", () => {
  const card = { key: "kanban/t_1|signin", board: "kanban", ticketId: "t_1", signIn: null };
  expect(isSignInCard(card)).toBe(true);
  // Each browser's pause has its own alert: "<board>/<ticketId>|signin:<browserId>".
  expect(isSignInCard({ ...card, key: "kanban/t_1|signin:b_1" })).toBe(true);
  expect(isSignInCard({ ...card, key: "kanban/t_1", signIn: { browserId: "b1", browserName: "Kanban", site: "x.com" } })).toBe(true);
  // An old alert (items: [], no signIn) or an ordinary one stays as it was.
  expect(isSignInCard({ key: null, board: null, ticketId: null, signIn: null })).toBe(false);
  expect(isSignInCard({ ...card, key: "kanban/t_1|review" })).toBe(false);
  expect(isSignInCard({ ...card, board: null })).toBe(false);
  expect(tapWord("got-it")).toBe("Stop reminders");
});
