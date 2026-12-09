import { expect, test } from "bun:test";
import { backFromMessage, backLabel, backToList, marker, openFromInbox, openFromList, openFromNotification, settleMessagesEntry, type Hist } from "./msgNav";

/** A pretend window.history: entries with state and address, a current index; pushState drops what was ahead. */
function fakeHistory(first: string, state: unknown = null) {
  const entries: { state: unknown; url: string }[] = [{ state, url: first }];
  let i = 0;
  const h: Hist & { entries: typeof entries; url: () => string; index: () => number } = {
    get state() { return entries[i].state; },
    get length() { return entries.length; },
    replaceState(s, _u, url) { entries[i] = { state: s, url }; },
    pushState(s, _u, url) { entries.splice(i + 1); entries.push({ state: s, url }); i++; },
    back() { if (i > 0) i--; },
    go(d) { i = Math.max(0, Math.min(entries.length - 1, i + d)); },
    entries,
    url: () => entries[i].url,
    index: () => i,
  };
  return h;
}

const BOARD = "#/kanban";
const MSG = "#/~messages/m1";

test("a notification opened over the board: Back returns to the board", () => {
  const h = fakeHistory(BOARD);
  expect(openFromNotification(h, MSG, BOARD)).toBe(true);
  expect(marker(h.state)).toBe("notif");
  expect(h.url()).toBe(MSG);
  // The hashchange that follows leaves it as it is.
  settleMessagesEntry(h, MSG, BOARD, BOARD);
  expect(h.entries.length).toBe(2);
  expect(backLabel(h.state)).toBe("‹ Back");
  expect(backToList(h, BOARD)).toBe("back");
  expect(h.url()).toBe(BOARD);
});

test("a notification opened over a ticket returns to that ticket", () => {
  const h = fakeHistory("#/kanban/t_1");
  openFromNotification(h, MSG, "#/kanban/t_1");
  expect(backToList(h, BOARD)).toBe("back");
  expect(h.url()).toBe("#/kanban/t_1");
});

test("a notification for a page that isn't a message just opens it", () => {
  const h = fakeHistory(BOARD);
  expect(openFromNotification(h, "#/kanban/t_1?read=m1", BOARD)).toBe(false);
  expect(openFromNotification(h, "#/~messages", BOARD)).toBe(false);
  expect(h.entries.length).toBe(1);
});

test("a notification for the message already on screen adds no entry", () => {
  const h = fakeHistory(MSG, { ckMsgs: "msg" });
  expect(openFromNotification(h, MSG, MSG)).toBe(true);
  expect(h.entries.length).toBe(1);
});

test("cold launch from a notification: the board goes under the message", () => {
  const h = fakeHistory(MSG);
  settleMessagesEntry(h, MSG, null, BOARD, true);
  expect(h.entries.map((e) => e.url)).toEqual([BOARD, MSG]);
  expect(marker(h.state)).toBe("notif");
  expect(backToList(h, BOARD)).toBe("back");
  expect(h.url()).toBe(BOARD);
});

test("a notification's entry with nothing under it: Back replaces it with the board", () => {
  const h = fakeHistory(MSG, { ckMsgs: "notif" });
  expect(backToList(h, BOARD)).toBe("replace");
  expect(h.url()).toBe(BOARD);
  expect(marker(h.state)).toBe(null);
});

test("a plain fresh load still puts the list and the board under the message", () => {
  const h = fakeHistory(MSG);
  settleMessagesEntry(h, MSG, null, BOARD);
  expect(h.entries.map((e) => e.url)).toEqual([BOARD, "#/~messages", MSG]);
  expect(backLabel(h.state)).toBe("‹ Alerts");
});

test("opened from the list: Back returns to the list", () => {
  const h = fakeHistory("#/~messages", { ckMsgs: "list" });
  openFromList(h, "m1");
  expect(backLabel(h.state)).toBe("‹ Alerts");
  expect(backToList(h, BOARD)).toBe("back");
  expect(h.url()).toBe("#/~messages");
});

test("a message that isn't an alert says Board and goes back past the list to the board", () => {
  const h = fakeHistory(MSG);
  settleMessagesEntry(h, MSG, null, BOARD);
  expect(backLabel(h.state, false)).toBe("‹ Board");
  expect(backLabel(h.state, true)).toBe("‹ Alerts");
  expect(backFromMessage(h, BOARD, false)).toBe("back");
  expect(h.url()).toBe(BOARD);
  expect(h.index()).toBe(0);
});

test("an alert's Back still lands on the list", () => {
  const h = fakeHistory("#/~messages", { ckMsgs: "list" });
  openFromList(h, "m1");
  expect(backFromMessage(h, BOARD, true)).toBe("back");
  expect(h.url()).toBe("#/~messages");
});

test("a non-alert on an old entry with nothing of ours under it: the board replaces it", () => {
  const h = fakeHistory(MSG);
  expect(backFromMessage(h, BOARD, false)).toBe("replace");
  expect(h.url()).toBe(BOARD);
  expect(marker(h.state)).toBe(null);
});

test("a non-alert a notification opened keeps ‹ Back to the page it opened over", () => {
  const h = fakeHistory("#/kanban/t_1");
  openFromNotification(h, MSG, "#/kanban/t_1");
  expect(backLabel(h.state, false)).toBe("‹ Back");
  expect(backFromMessage(h, BOARD, false)).toBe("back");
  expect(h.url()).toBe("#/kanban/t_1");
});

test("opened from the phone's Inbox tab: says Inbox, and Back (alert or not) returns to the tab", () => {
  for (const alert of [true, false]) {
    const h = fakeHistory(BOARD);
    openFromInbox(h, "m1");
    expect(h.url()).toBe(MSG);
    // The hashchange that follows leaves it as it is.
    settleMessagesEntry(h, MSG, BOARD, BOARD);
    expect(h.entries.map((e) => e.url)).toEqual([BOARD, MSG]);
    expect(backLabel(h.state, alert)).toBe("‹ Inbox");
    expect(backFromMessage(h, BOARD, alert)).toBe("back");
    expect(h.url()).toBe(BOARD);
  }
});
