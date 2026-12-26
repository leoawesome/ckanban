// A tap of the user's own that didn't reach the board says so, also while the "can't reach the board" strip holds back
// the errors of loading in the background. Nothing else on the screen would tell: the page showed the change at once.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, beforeEach, expect, test } from "bun:test";
import type { InboxItem, Ticket } from "../lib/api";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
const original = globalThis.fetch;
// The last test's own drawing must be over before the page is gone.
afterAll(() => { flushSync(() => root?.unmount()); globalThis.fetch = original; return GlobalRegistrator.unregister(); });
const { createElement, useRef, useState } = await import("react");
const { createRoot } = await import("react-dom/client");
const { flushSync } = await import("react-dom");
const { Toaster, dismissToast, toast } = await import("../components/toast");
const { useTracking } = await import("./useTracking");
const { useCardMoves } = await import("./useCardMoves");
const { useSnooze } = await import("./useSnooze");
const { useInboxActions } = await import("./useInboxActions");
const { once } = await import("../features/ticket/startOnce");
const { boardDown } = await import("../lib/boardDown");
const { until } = await import("../lib/pageWait");

let up = true;
/** Words the board refuses the next changes with (409). */
let refuse = "";
/** What the page asked for again: a ticket's id, or "inbox". */
let loaded: string[] = [];
const sent: any[] = [];
/** The board: answers a change with the ticket as saved, or not at all. */
globalThis.fetch = (async (url: string, init?: RequestInit) => {
  if (!up) throw new TypeError("Failed to fetch");
  if (init?.method === "PATCH") sent.push(JSON.parse(String(init.body)));
  if (refuse && init?.method === "PATCH") return Response.json({ error: refuse }, { status: 409 });
  const id = url.match(/tickets\/([^/]+)/)?.[1];
  return Response.json(id ? { ...tickets.find((t) => t.id === id), ...JSON.parse(String(init?.body ?? "{}")) } : {});
}) as unknown as typeof fetch;

const ticket = (id: string, title: string) => ({ id, title, status: "review", order: 1, attention: { kind: "review", label: "l", since: "x" }, tracking: null }) as unknown as Ticket;
let tickets: Ticket[] = [];
let shown: Ticket[] = [];
let hooks: ReturnType<typeof useCardMoves> & ReturnType<typeof useInboxActions> & ReturnType<typeof useSnooze> & { sleep: (id: string) => void } & { track: ReturnType<typeof useTracking> };
function Page() {
  const [list, setTickets] = useState(tickets);
  const slugRef = useRef<string | null>("b");
  const live = useRef({ tickets: list });
  live.current = { tickets: list };
  const base = { loadInbox() { loaded.push("inbox"); }, loadTickets: async (_b: string, ids?: string[]) => { loaded.push(...ids ?? []); throw new Error("no answer"); }, setTickets, slugRef, slug: "b" };
  const track = useTracking({ ...base, inbox: [], tickets: list });
  const snooze = useSnooze({ ...base, profileName: "B", setInbox() {}, setSnoozed() {}, snoozed: [], tickets: list, track });
  const moves = useCardMoves({ ...base, live: live as any, tickets: list, bringBack: snooze.bringBack });
  const sleep = (id: string) => setTickets((l) => l.map((t) => (t.id === id ? { ...t, attention: null, snoozed: { attention: t.attention!, until: "9999-12-31T23:59:59.000Z" } } : t)));
  hooks = { sleep, ...moves, ...snooze, ...useInboxActions({ ...base, tickets: list, move: moves.move, openTicket() {}, setInbox() {}, setSlug() {}, setSnoozed() {}, track }), track };
  shown = list;
  return createElement(Toaster);
}
let root: ReturnType<typeof createRoot> | undefined;
const lines = () => [...document.querySelectorAll(".toast.error:not(.leaving) .toast-text")].map((t) => t.textContent);
beforeEach(async () => {
  for (const t of document.querySelectorAll<HTMLElement>(".toast")) dismissToast(Number(t.dataset.id));
  await until(() => !document.querySelector(".toast"));
  root?.unmount();
  document.body.innerHTML = "";
  up = true;
  loaded = [];
  boardDown.answered();
  tickets = [ticket("t1", "Refund"), ticket("t2", "Bags"), ticket("t3", "Wood"), ticket("t4", "Lamps")];
  root = createRoot(document.body.appendChild(document.createElement("div")));
  flushSync(() => root!.render(createElement(Page)));
});
const item = (id: string, profile = "b") => ({ profile, id, title: tickets.find((t) => t.id === id)!.title, attention: { kind: "review", label: "l", since: "x" } }) as unknown as InboxItem;
const stopIt = (id: string) => { tickets.find((t) => t.id === id)!.outcome = "stopped"; };
const undo = () => flushSync(() => [...document.querySelectorAll<HTMLButtonElement>(".toast-action")].pop()!.click());
const GONE = "the board isn't answering.";

const taps: [string, () => unknown, string][] = [
  ["Mark done", () => hooks.move("t1", "done"), `Couldn't mark Refund done: ${GONE}`],
  ["move", () => hooks.move("t1", "backlog"), `Couldn't move Refund to Backlog: ${GONE}`],
  ["pin", () => hooks.pin("t1", true), `Couldn't pin Refund: ${GONE}`],
  ["Tracking only", () => hooks.track("b", "t1", true), `Couldn't turn Tracking only on for Refund: ${GONE}`],
  ["Mark done in the Inbox, another board", () => hooks.inboxDone(item("t1", "c")), `Couldn't mark Refund done: ${GONE}`],
  ["snooze", () => hooks.inboxSnooze(item("t1"), true), `Couldn't snooze Refund: ${GONE}`],
  ["unsnooze", () => hooks.inboxSnooze(item("t1"), false), `Couldn't unsnooze Refund: ${GONE}`],
  ["Unsnooze on the board", () => { flushSync(() => hooks.sleep("t1")); return hooks.bringBack("b", "t1"); }, `Couldn't unsnooze Refund: ${GONE}`],
  ["snooze all", () => hooks.inboxSnoozeAll([item("t1"), item("t2")]), `Couldn't snooze 2 of 2 tickets: ${GONE}`],
];
for (const [name, tap, says] of taps) {
  test(`${name} without a connection says so and stays`, async () => {
    up = false;
    boardDown.suspect();
    // Loading in the background stays quiet: the strip says it.
    toast("Couldn't load the tickets", { tone: "error", quiet: true });
    flushSync(() => void tap());
    await until(() => lines().length > 0);
    expect(lines()).toEqual([says]);
    // The page doesn't keep showing what didn't happen.
    const as = shown[0];
    expect([as.status, as.pinnedAt ?? null, as.tracking ?? null]).toEqual(["review", null, null]);
    expect([!!as.attention, !!as.snoozed]).toEqual(name.toLowerCase().startsWith("unsnooze") ? [false, true] : [true, false]);
  });
}

const undos: [string, () => unknown, string][] = [
  ["Mark done", () => hooks.move("t1", "done"), `Couldn't move Refund to Need me: ${GONE}`],
  ["pin", () => hooks.pin("t1", true), `Couldn't unpin Refund: ${GONE}`],
  ["Tracking only", () => hooks.track("b", "t1", true), `Couldn't turn Tracking only off for Refund: ${GONE}`],
  ["Mark done in the Inbox, another board", () => hooks.inboxDone(item("t1", "c")), `Couldn't move Refund to Need me: ${GONE}`],
  ["snooze", () => hooks.inboxSnooze(item("t1"), true), `Couldn't unsnooze Refund: ${GONE}`],
  ["snooze all", () => hooks.inboxSnoozeAll([item("t1"), item("t2")]), `Couldn't unsnooze 2 of 2 tickets: ${GONE}`],
];
for (const [name, tap, says] of undos) {
  test(`Undo of ${name} without a connection says so`, async () => {
    flushSync(() => void tap());
    await until(() => !!document.querySelector(".toast-action"));
    up = false;
    undo();
    await until(() => lines().length > 0);
    expect(lines()).toEqual([says]);
  });
}

test("three lost taps are three lines, a fourth takes the oldest's place, and the same one again doesn't stack", async () => {
  up = false;
  for (const id of ["t1", "t2", "t3"]) await hooks.move(id, "done");
  await until(() => lines().length === 3);
  await hooks.move("t3", "done");
  await until(() => lines().length === 3);
  expect(lines().map((l) => l!.split(" ")[2])).toEqual(["Refund", "Bags", "Wood"]);
  await hooks.move("t4", "done");
  await until(() => lines().some((l) => l!.includes("Lamps")));
  expect(lines().map((l) => l!.split(" ")[2])).toEqual(["Bags", "Wood", "Lamps"]);
});

test("a lost tap's line stays when later taps go through", async () => {
  up = false;
  await hooks.move("t1", "done");
  up = true;
  boardDown.answered();
  for (const id of ["t2", "t3", "t4"]) await hooks.move(id, "done");
  await until(() => [...document.querySelectorAll(".toast")].some((t) => t.textContent!.includes("Lamps")));
  expect(lines()).toEqual([`Couldn't mark Refund done: ${GONE}`]);
});

// On a phone a long title is cut off at its end, so what happened stands before it.
const done: [string, () => unknown, string][] = [
  ["a move", () => hooks.move("t1", "backlog"), "Moved to Backlog: Refund"],
  ["Mark done", () => hooks.move("t1", "done"), "Shipped: Refund"],
  ["Mark done in the Inbox, another board", () => hooks.inboxDone(item("t1", "c")), "Shipped: Refund"],
  // He stopped it himself: nothing was shipped.
  ["Mark done on a stopped ticket", () => { stopIt("t1"); return hooks.move("t1", "done"); }, "Moved to Done: Refund"],
  ["Mark done on a stopped ticket in the Inbox, another board", () => { stopIt("t1"); return hooks.inboxDone(item("t1", "c")); }, "Moved to Done: Refund"],
  ["snooze", () => hooks.inboxSnooze(item("t1"), true, "week"), "Snoozed for a week: Refund"],
  ["snooze for an hour", () => hooks.inboxSnooze(item("t1"), true, "hour"), "Snoozed for an hour: Refund"],
  ["snooze until undone", () => hooks.inboxSnooze(item("t1"), true, "forever"), "Snoozed until you unsnooze: Refund"],
];
for (const [name, tap, says] of done) {
  test(`${name} says the result before the title`, async () => {
    flushSync(() => void tap());
    await until(() => !!document.querySelector(".toast:not(.leaving) .toast-text"));
    expect(document.querySelector(".toast:not(.leaving) .toast-text")!.textContent).toBe(says);
  });
}

test("a start from the board says which status the page showed; another move doesn't", async () => {
  sent.length = 0;
  await hooks.move("t1", "backlog");
  await until(() => shown.find((t) => t.id === "t1")?.status === "backlog");
  await hooks.move("t1", "ready");
  expect(sent).toEqual([{ status: "backlog" }, { status: "ready", sawStatus: "backlog" }]);
});

test("a card doesn't move while its open ticket's Start work is on its way", async () => {
  sent.length = 0;
  const wait = Promise.withResolvers<void>();
  const out = once("b", "t1", "start", () => wait.promise);
  await hooks.move("t1", "ready");
  expect(sent).toEqual([]);
  wait.resolve();
  await out;
  await hooks.move("t1", "ready");
  expect(sent).toEqual([{ status: "ready", sawStatus: "review" }]);
});

// ---- Mark done says what the page showed (sawStatus) ----
const AGAIN = "@pip started working again. Stop it first, or wait until it's finished.";
const redraw = (change: object) => {
  root!.unmount();
  tickets = tickets.map((t) => (t.id === "t1" ? { ...t, ...change } as Ticket : t));
  root = createRoot(document.body.appendChild(document.createElement("div")));
  flushSync(() => root!.render(createElement(Page)));
};
const says: [string, object, () => unknown, boolean][] = [
  ["in Need me", {}, () => hooks.move("t1", "done"), true],
  ["with D", {}, () => hooks.markDone("t1"), true],
  ["in Need me with a question from Planning", { status: "planning", attention: { kind: "questions", label: "l", since: "x" } }, () => hooks.move("t1", "done"), true],
  ["in the Inbox", {}, () => hooks.inboxDone(item("t1")), true],
  ["in the Inbox, another board", {}, () => hooks.inboxDone(item("t1", "c")), true],
  ["in an Inbox row older than the run", { running: true, attention: null }, () => hooks.inboxDone(item("t1")), true],
  ["in an Inbox row older than the run, another board", { running: true, attention: null }, () => hooks.inboxDone(item("t1", "c")), true],
  ["working, still in Review", { running: true, attention: null }, () => hooks.move("t1", "done"), false],
  ["working, from the Inbox", { running: true }, () => hooks.inboxDone(item("t1")), false],
  ["working, from the Inbox, another board", { running: true }, () => hooks.inboxDone(item("t1", "c")), false],
  ["in In Progress", { status: "in_progress", attention: null, running: true }, () => hooks.move("t1", "done"), false],
  ["in Backlog", { status: "backlog", attention: null }, () => hooks.move("t1", "done"), false],
  ["as a feature whose tasks work", { main: true, familyWorking: 1, attention: null }, () => hooks.move("t1", "done"), false],
];
for (const [name, change, tap, field] of says) {
  test(`Mark done on a ticket shown ${name} ${field ? "says it was in Need me" : "sends no field"}`, async () => {
    redraw(change);
    sent.length = 0;
    flushSync(() => void tap());
    await until(() => sent.length > 0);
    expect(sent[0]).toEqual({ status: "done", ...(field ? { sawStatus: "review" } : {}) });
  });
}

test("Undo back to Done sends no field", async () => {
  redraw({ status: "done", attention: null });
  sent.length = 0;
  flushSync(() => void hooks.move("t1", "review"));
  await until(() => !!document.querySelector(".toast-action"));
  undo();
  await until(() => sent.length > 1);
  expect(sent[1]).toEqual({ status: "done", order: 1 });
});

test("a run that starts while the page asks about unfinished tasks doesn't lose what was shown at the press", async () => {
  redraw({ main: true, familyCard: { open: 1, tools: 2, running: [] } });
  sent.length = 0;
  flushSync(() => void hooks.move("t1", "done"));
  await until(() => !!hooks.parkAsk);
  const ask = hooks.parkAsk!;
  expect(ask.saw).toEqual({ sawStatus: "review" });
  expect(sent).toEqual([]);
  await hooks.move(ask.id, ask.status, ask.order, true, true, undefined, ask.saw);
  expect(sent[0]).toEqual({ status: "done", sawStatus: "review" });
});

for (const [name, tap] of [["the board", () => hooks.move("t1", "done")], ["another board's Inbox row", () => hooks.inboxDone(item("t1", "c"))]] as [string, () => unknown][]) {
  test(`Mark done refused because work started again, from ${name}: the card stays and the line names the ticket`, async () => {
    refuse = AGAIN;
    try {
      flushSync(() => void tap());
      await until(() => lines().length > 0);
      expect(lines()).toEqual([`Couldn't mark Refund done: ${AGAIN}`]);
      expect(shown[0].status).toBe("review");
      expect(document.body.textContent).not.toContain("Shipped");
      expect(loaded).toEqual([name === "the board" ? "t1" : "inbox"]);
    } finally {
      refuse = "";
    }
  });
}
