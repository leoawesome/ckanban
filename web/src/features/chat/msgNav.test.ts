import { expect, test } from "bun:test";
import { backLabel, backToList, marker, openFromList, openFromNotification, settleMessagesEntry, stepTo, type Hist } from "./msgNav";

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
  expect(backLabel(h.state)).toBe("‹ Messages");
});

test("opened from the list: Back returns to the list", () => {
  const h = fakeHistory("#/~messages", { ckMsgs: "list" });
  openFromList(h, "m1");
  expect(backLabel(h.state)).toBe("‹ Messages");
  expect(backToList(h, BOARD)).toBe("back");
  expect(h.url()).toBe("#/~messages");
});

test("stepping to another message keeps the notification's marker, so Back still returns", () => {
  const h = fakeHistory(BOARD);
  openFromNotification(h, MSG, BOARD);
  stepTo(h, "m2");
  expect(h.url()).toBe("#/~messages/m2");
  expect(marker(h.state)).toBe("notif");
  settleMessagesEntry(h, "#/~messages/m2", MSG, BOARD);
  expect(h.entries.length).toBe(2);
  expect(backToList(h, BOARD)).toBe("back");
  expect(h.url()).toBe(BOARD);
});

test("stepping from the list's message keeps it a list message", () => {
  const h = fakeHistory("#/~messages", { ckMsgs: "list" });
  openFromList(h, "m1");
  stepTo(h, "m2");
  expect(marker(h.state)).toBe("msg");
});
