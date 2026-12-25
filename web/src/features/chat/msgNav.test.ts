import { expect, test } from "bun:test";
import { backFromMessage, backLabel, marker, openFromInbox, openFromNotification, settleMessagesEntry, type Hist } from "./msgNav";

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

const INBOX = "#/~messages";

test("a notification opened over the board or a ticket returns there", () => {
  for (const under of [BOARD, "#/kanban/t_1"]) {
    const h = fakeHistory(under);
    expect(openFromNotification(h, MSG, under)).toBe(true);
    expect([marker(h.state), h.url()]).toEqual(["notif", MSG]);
    // The hashchange that follows leaves it as it is.
    settleMessagesEntry(h, MSG, false);
    expect(h.entries.length).toBe(2);
    expect(backLabel(h.state)).toBe("‹ Back");
    expect(backFromMessage(h)).toBe("back");
    expect(h.url()).toBe(under);
  }
});

test("a notification for a page that isn't a message just opens it", () => {
  const h = fakeHistory(BOARD);
  expect(openFromNotification(h, "#/kanban/t_1?read=m1", BOARD)).toBe(false);
  expect(openFromNotification(h, INBOX, BOARD)).toBe(false);
  expect(h.entries.length).toBe(1);
});

test("a notification for the message already on screen adds no entry", () => {
  const h = fakeHistory(MSG, { ckMsgs: "msg" });
  expect(openFromNotification(h, MSG, MSG)).toBe(true);
  expect(h.entries.length).toBe(1);
});

test("the app started on a message (Telegram, a notification): the Inbox is right under it", () => {
  const h = fakeHistory(MSG);
  settleMessagesEntry(h, MSG, true);
  expect(h.entries.map((e) => e.url)).toEqual([INBOX, MSG]);
  expect(marker(h.entries[0].state)).toBe("list");
  expect(backLabel(h.state)).toBe("‹ Inbox");
  // A reload on it adds nothing.
  settleMessagesEntry(h, MSG, true);
  expect(h.entries.length).toBe(2);
  expect(backFromMessage(h)).toBe("back");
  expect(h.url()).toBe(INBOX);
});

test("a plain link to a message inside the app returns to the page it was on", () => {
  const h = fakeHistory(BOARD);
  h.pushState(null, "", MSG);
  settleMessagesEntry(h, MSG, false);
  expect(h.entries.map((e) => e.url)).toEqual([BOARD, MSG]);
  expect(backLabel(h.state)).toBe("‹ Back");
  expect(backFromMessage(h)).toBe("back");
  expect(h.url()).toBe(BOARD);
});

test("an entry with nothing under it: Back puts the Inbox there", () => {
  for (const state of [null, { ckMsgs: "notif" }]) {
    const h = fakeHistory(MSG, state);
    expect(backFromMessage(h)).toBe("replace");
    expect([h.url(), marker(h.state)]).toEqual([INBOX, "list"]);
  }
});

test("Details in the Inbox: says Inbox, and Back returns to it", () => {
  const h = fakeHistory(BOARD);
  openFromInbox(h, "m1");
  settleMessagesEntry(h, MSG, false);
  expect(h.entries.map((e) => e.url)).toEqual([BOARD, MSG]);
  expect(backLabel(h.state)).toBe("‹ Inbox");
  expect(backFromMessage(h)).toBe("back");
  expect(h.url()).toBe(BOARD);
});

test("the Inbox's own address is no message", () => {
  const h = fakeHistory(INBOX);
  settleMessagesEntry(h, INBOX, true);
  expect(h.entries).toEqual([{ state: null, url: INBOX }]);
});
