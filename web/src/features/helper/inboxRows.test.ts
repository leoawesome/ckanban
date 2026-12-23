import { expect, test } from "bun:test";
import type { AlertCard, InboxItem } from "../../lib/api";
import { inboxRows } from "./inboxRows";

const item = (id: string, profile = "west") => ({ profile, profileName: profile, id, title: id, attention: { kind: "reply", label: "New reply", since: "2026-12-24T00:00:00.000Z" } }) as InboxItem;
const alert = (id: string, ticketId: string | null, more: Partial<AlertCard> = {}) => ({ id, firstId: id, key: null, at: "", lastAt: "", oneLine: id, board: ticketId && "west", boardName: ticketId && "West", ticketId, title: ticketId, reminders: 0, tickets: ticketId ? 1 : 0, ...more }) as AlertCard;
const shown = (r: ReturnType<typeof inboxRows>) => [r.urgent.map((u) => u.card.id), r.rest.map((i) => `${i.profile}/${i.id}`), r.total];

test("an alert and its ticket count once; the same id on another board is another ticket", () => {
  expect(shown(inboxRows([item("t1"), item("t1", "east"), item("t2")], [], [alert("a", "t1")]))).toEqual([["a"], ["east/t1", "west/t2"], 3]);
  expect(shown(inboxRows([item("t1")], [], [alert("a", "t1"), alert("logged-out", null)]))).toEqual([["a", "logged-out"], [], 2]);
});

test("every ticket keeps its row while the alerts load", () => {
  expect(shown(inboxRows([item("t1"), item("t2")], [], null))).toEqual([[], ["west/t1", "west/t2"], 2]);
});

test("an alert whose ticket isn't in the list yet still shows and counts", () => {
  expect(shown(inboxRows([], [], [alert("a", "t1")]))).toEqual([["a"], [], 1]);
});

test("two alerts on one ticket are one card, a sign-in first", () => {
  const signIn = { signIn: { browserId: "b", browserName: "Work", site: "x.com" } };
  expect(shown(inboxRows([item("t1")], [], [alert("new", "t1"), alert("old", "t1")]))).toEqual([["new"], [], 1]);
  expect(shown(inboxRows([item("t1")], [], [alert("new", "t1"), alert("sign", "t1", signIn)]))).toEqual([["sign"], [], 1]);
});

test("an alert about several tickets is a card for each that still waits", () => {
  const each = ["t1", "t2"].map((id) => ({ key: `west/${id}`, board: "west", boardName: "West", ticketId: id, title: `Title ${id}` }));
  const r = inboxRows([item("t1"), item("t2"), item("t3")], [], [alert("a", null, { tickets: 3, each })]);
  expect(r.urgent.map((u) => [u.card.oneLine, u.card.key, u.card.tickets, u.item?.id])).toEqual([["Title t1", "west/t1", 1, "t1"], ["Title t2", "west/t2", 1, "t2"]]);
  expect([r.rest.map((i) => i.id), r.total]).toEqual([["t3"], 3]);
});

test("a ticket just marked done or snoozed takes its alert along, and an Undo brings it back", () => {
  const settled = new Set(["west/t1"]);
  expect(inboxRows([], [], [alert("a", "t1")], settled).total).toBe(0);
  expect(inboxRows([item("t1")], [], [alert("a", "t1")], settled).total).toBe(1);
  expect(inboxRows([], [item("t1")], [alert("a", "t1")]).total).toBe(0);
});
