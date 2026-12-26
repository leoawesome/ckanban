import { expect, test } from "bun:test";
import type { Status } from "./columns";
import { boardColumnOf, COLUMNS, columnHint, columnNeighbours, columnOrder, dropOrder, groupByColumn, leavesTracking, menuPick, needsMe, nextCheck, nextInColumn, placeOf, regroupByColumn, STATUS_MENU, staysPut } from "./columns";
import { opensNewTab } from "../../lib/links";

const tk = (id: string, status: Status, order: number, extra: { slotWait?: { at: string }; pinnedAt?: string | null } = {}) => ({ id, status, order, ...extra });

const board = [
  tk("b1", "backlog", 0), tk("p2", "planning", 1), tk("p1", "planning", 0), tk("p3", "planning", 2),
  tk("q1", "ready", 0), tk("r1", "in_progress", 0), tk("d1", "done", 0),
];

test("columnOrder lists one board column top to bottom; In Progress includes the queue", () => {
  expect(columnOrder(board, "planning")).toEqual(["p1", "p2", "p3"]);
  expect(columnOrder(board, "in_progress")).toEqual(["r1", "q1"]);
  expect(columnOrder(board, "review")).toEqual([]);
});

test("boardColumnOf puts queued tickets under In Progress", () => {
  expect(boardColumnOf(tk("q", "ready", 0))).toBe("in_progress");
  expect(boardColumnOf(tk("p", "planning", 0))).toBe("planning");
});

test("the status menu has no Queued entry; picking In Progress queues a ticket that isn't there yet", () => {
  expect(STATUS_MENU.map((c) => c.label)).toEqual(["Backlog", "Planning", "In Progress", "Need me", "Done"]);
  expect(STATUS_MENU.find((c) => c.id === "in_progress")!.hint).toBe("Your teammate starts the work now, or as soon as a slot is free");
  expect(menuPick(tk("b", "backlog", 0), "in_progress")).toBe("ready");
  expect(menuPick(tk("q", "ready", 0), "in_progress")).toBe("ready");
  expect(menuPick(tk("r", "in_progress", 0), "in_progress")).toBe("in_progress");
  expect(menuPick(tk("r", "in_progress", 0), "review")).toBe("review");
});

test("columnNeighbours stays in the column and stops at its ends", () => {
  const order = columnOrder(board, "planning");
  expect(columnNeighbours(order, "planning", "p1", board)).toEqual({ prev: null, next: "p2" });
  expect(columnNeighbours(order, "planning", "p3", board)).toEqual({ prev: "p2", next: null });
});

test("columnNeighbours keeps the open ticket's place after it moves, and skips others that left", () => {
  const order = columnOrder(board, "planning");
  const moved = board.map((t) => (t.id === "p2" ? { ...t, status: "done" as Status } : t));
  expect(columnNeighbours(order, "planning", "p2", moved)).toEqual({ prev: "p1", next: "p3" });
  // Stepped on to p3: p2 is now in Done, so Prev skips it.
  expect(columnNeighbours(order, "planning", "p3", moved)).toEqual({ prev: "p1", next: null });
  const deleted = board.filter((t) => t.id !== "p2");
  expect(columnNeighbours(order, "planning", "p1", deleted)).toEqual({ prev: null, next: "p3" });
});

test("opensNewTab: every link but same-page hash links", () => {
  expect(opensNewTab("https://example.com")).toBe(true);
  expect(opensNewTab("/api/attachments/x.png")).toBe(true);
  expect(opensNewTab("mailto:a@b.c")).toBe(true);
  expect(opensNewTab("#/kanban/t_1")).toBe(false);
  expect(opensNewTab(null)).toBe(false);
  expect(opensNewTab("")).toBe(false);
});

const pins = [
  tk("r1", "review", 0), tk("r2", "review", 1), tk("old", "review", 5, { pinnedAt: "2026-11-10T10:00:00.000Z" }),
  tk("new", "review", 9, { pinnedAt: "2026-11-11T10:00:00.000Z" }), tk("r3", "review", 2, { pinnedAt: null }),
];

test("pinned cards come first in their column, newest pin first, then the usual order", () => {
  expect(columnOrder(pins, "review")).toEqual(["new", "old", "r1", "r2", "r3"]);
});

test("a pinned ticket that moves to another column shows at the top there among the pinned cards", () => {
  const moved = pins.map((t) => (t.id === "old" ? { ...t, status: "backlog" as Status } : t));
  const backlog = [...moved, tk("b1", "backlog", -3), tk("b2", "backlog", -2, { pinnedAt: "2026-11-09T00:00:00.000Z" })];
  expect(columnOrder(backlog, "backlog")).toEqual(["old", "b2", "b1"]);
  expect(columnOrder(backlog, "review")).toEqual(["new", "r1", "r2", "r3"]);
});

test("in the queue pinned cards come first, then replies waiting for a slot (oldest first), then order", () => {
  const q = [
    tk("q1", "ready", 0), tk("w2", "in_progress", 0, { slotWait: { at: "2026-11-11T02:00:00.000Z" } }),
    tk("w1", "in_progress", 0, { slotWait: { at: "2026-11-11T01:00:00.000Z" } }), tk("qp", "ready", 7, { pinnedAt: "2026-11-11T00:00:00.000Z" }),
  ];
  expect(groupByColumn(q).get("ready")!.map((t) => t.id)).toEqual(["qp", "w1", "w2", "q1"]);
});

test("columnNeighbours follows the pinned order", () => {
  const order = columnOrder(pins, "review");
  expect(columnNeighbours(order, "review", "old", pins)).toEqual({ prev: "new", next: "r1" });
  expect(columnNeighbours(order, "review", "r1", pins)).toEqual({ prev: "old", next: "r2" });
});

test("dropOrder: an unpinned card dropped onto the pinned cards lands at the top of the unpinned ones", () => {
  const list = groupByColumn(pins).get("review")!.filter((t) => t.id !== "r2");
  const r2 = pins.find((t) => t.id === "r2")!;
  // Dropped on "new" (index 0) or "old" (index 1): above r1 (order 0).
  expect(dropOrder(r2, "review", list, 0)).toBe(-1);
  expect(dropOrder(r2, "review", list, 1)).toBe(-1);
  // Between r1 (0) and r3 (2).
  expect(dropOrder(r2, "review", list, 3)).toBe(1);
  // At the end.
  expect(dropOrder(r2, "review", list, list.length)).toBe(3);
});

test("dropOrder: a pinned card keeps its pin place in its column, and goes on top of the unpinned cards in a new one", () => {
  const list = groupByColumn(pins).get("review")!.filter((t) => t.id !== "old");
  const old = pins.find((t) => t.id === "old")!;
  expect(dropOrder(old, "review", list, 3)).toBeNull();
  const backlog = [tk("b1", "backlog", 4), tk("b2", "backlog", 8)];
  expect(dropOrder(old, "backlog", backlog, 2)).toBe(3);
  expect(dropOrder(old, "done", [], 0)).toBe(1);
});

test("regroupByColumn keeps the lists of columns whose cards didn't change", () => {
  const first = regroupByColumn(board, null);
  const changed = board.map((t) => (t.id === "p1" ? { ...t } : t));
  const next = regroupByColumn(changed, first);
  expect(next.get("backlog")).toBe(first.get("backlog")!);
  expect(next.get("done")).toBe(first.get("done")!);
  expect(next.get("planning")).not.toBe(first.get("planning")!);
  expect(next.get("planning")!.map((t) => t.id)).toEqual(["p1", "p2", "p3"]);
});

test("next after Done uses the column the ticket is in now, in the board's current order", () => {
  // Opened in In Progress (i1, i2), then moved to Review while open: Done goes on to the Review card after it.
  const tickets = [
    tk("i1", "in_progress", 1), tk("i2", "in_progress", 2),
    tk("r1", "review", 1), tk("moved", "review", 2), tk("r3", "review", 3),
  ];
  expect(nextInColumn(tickets, "moved")).toBe("r3");
  // The board's current order counts: r3 dragged above it means nothing is left after it.
  const reordered = tickets.map((t) => (t.id === "r3" ? { ...t, order: 0 } : t));
  expect(nextInColumn(reordered, "moved")).toBeNull();
  // Queued tickets show under In Progress, after the running ones.
  expect(nextInColumn([tk("q", "ready", 0), tk("i1", "in_progress", 5)], "i1")).toBe("q");
  // Not on the board (hidden by a search): no next, the panel closes.
  expect(nextInColumn(tickets, "gone")).toBeNull();
});

test("column hints say your teammate, or whoever sits at the ticket", () => {
  const planning = STATUS_MENU.find((c) => c.id === "planning")!.hint;
  expect(planning).toStartWith("Your teammate interviews you");
  expect(columnHint(planning, "@rex")).toBe(planning.replace("Your teammate", "@rex"));
  expect(columnHint("Talk it through with your teammate first", "@hoot")).toBe("Talk it through with @hoot first");
});

test("Need me holds every card that waits on the user, blocking ones first", () => {
  const at = (kind: string, since: string) => ({ kind, since });
  const ts = [
    { id: "rev", status: "review" as const, order: 1, attention: at("review", "2026-12-20T03:00:00Z") },
    { id: "ask", status: "planning" as const, order: 2, attention: at("questions", "2026-12-20T01:00:00Z") },
    { id: "fail", status: "in_progress" as const, order: 3, attention: at("failed", "2026-12-20T02:00:00Z") },
    { id: "run", status: "in_progress" as const, order: 4, running: true, attention: at("huddle", "2026-12-20T02:00:00Z") },
    { id: "plan", status: "planning" as const, order: 5 },
    { id: "fin", status: "done" as const, order: 6, attention: at("review", "2026-12-20T02:00:00Z") },
  ];
  const g = groupByColumn(ts);
  expect(g.get("review")!.map((t) => t.id)).toEqual(["fail", "ask", "rev"]);
  expect(g.get("in_progress")!.map((t) => t.id)).toEqual(["run"]);
  expect(g.get("planning")!.map((t) => t.id)).toEqual(["plan"]);
  expect(boardColumnOf(ts[1])).toBe("review");
  expect(COLUMNS.find((c) => c.id === "review")!.label).toBe("Need me");
});

test("a main ticket in Review leaves Need me while its tasks work and nothing waits on the user", () => {
  const busy = { main: true, familyWorking: 1 };
  const at = (extra: object) => boardColumnOf({ ...tk("m", "review", 0), ...extra });
  expect(at(busy)).toBe("in_progress");
  expect(at({ ...busy, attention: null })).toBe("in_progress");
  // Between two tasks its own run goes on with the plan: the card doesn't jump back for that.
  expect(at({ main: true, running: true, plan: { state: "running" } })).toBe("in_progress");
  // A question, or a result to check while a ticket the user added works, keeps it there.
  expect(at({ ...busy, attention: { kind: "questions", since: "" } })).toBe("review");
  expect(at({ ...busy, attention: { kind: "review", since: "" } })).toBe("review");
  // Nothing works any more, or it only answers a message: it stays where it is.
  expect(at({ main: true })).toBe("review");
  expect(at({ main: true, running: true })).toBe("review");
  expect(at({ running: true })).toBe("review");
});

test("a ticket resting at the usage limit that goes on by itself stands in In Progress; one where the user must pick stays", () => {
  const rest = { outcome: "limit", limit: { auto: true } };
  const at = (extra: object, status: Status = "review") => boardColumnOf({ ...tk("m", status, 0), ...rest, ...extra });
  expect(at({})).toBe("in_progress");
  expect(at({ attention: null, main: true, plan: { state: "running" } })).toBe("in_progress");
  // It doesn't go on by itself, or something else waits for the user.
  expect(at({ limit: { auto: false }, attention: { kind: "limit", since: "" } })).toBe("review");
  expect(at({ limit: { auto: false } })).toBe("review");
  expect(at({ limit: null })).toBe("review");
  expect(at({ attention: { kind: "questions", since: "" } })).toBe("review");
  // Nothing moves in a paused plan until the user resumes it.
  expect(at({ main: true, plan: { state: "paused" } })).toBe("review");
  // An old outcome says nothing once it is over, and the other tiles keep their cards.
  expect(at({ outcome: "done" })).toBe("review");
  expect(at({}, "done")).toBe("done");
  expect(at({}, "planning")).toBe("planning");
  expect(at({ tracking: { on: true } })).toBe("tracking");
});

test("finished work that only waits for the board's restart rests in Tracking, not in Need me", () => {
  const waits = { ...tk("w", "review", 0), outcome: "done", followUp: { dueAt: "2026-12-27T02:00:00.000Z", wait: { kind: "restart" } } };
  const at = (more: object) => placeOf({ ...waits, ...more });
  expect(at({})).toBe("tracking");
  // The server names what the user must do: it leads Need me as ever.
  expect(at({ attention: { kind: "questions", since: "" } })).toBe("review");
  expect(at({ outcome: "blocked", attention: { kind: "blocked", since: "" } })).toBe("review");
  // An open pull request needs the user: the server says so.
  expect(at({ attention: { kind: "review", since: "" } })).toBe("review");
  expect(at({ followUp: { ...waits.followUp, wait: { kind: "pr" } } })).toBe("review");
  expect(at({ followUp: null })).toBe("review");
  expect(at({ running: true })).toBe("review");
  expect(at({ status: "done" })).toBe("done");
});

const eye = { tracking: { on: true as const, since: "2026-12-22T00:00:00.000Z" } };
const asks = { attention: { kind: "reply", since: "2026-12-23T00:00:00.000Z" } };
const at = (status: Status, extra: object = {}) => boardColumnOf({ ...tk("t", status, 0), ...eye, ...extra });

test("a quiet Tracking only card from Planning sits in Tracking, not in Planning", () => {
  expect(at("planning")).toBe("tracking");
});

test("a quiet Tracking only card in Review sits in Tracking, not in Need me", () => {
  expect(at("review")).toBe("tracking");
});

test("a Tracking only card leaves Tracking while it works, is queued or a follow-up asks; Done stays in Done", () => {
  expect(at("backlog")).toBe("tracking");
  expect(at("done")).toBe("done");
  expect(at("ready")).toBe("in_progress");
  expect(at("planning", { running: true })).toBe("in_progress");
  expect(at("review", { running: true })).toBe("in_progress");
  expect(at("review", { main: true, familyWorking: 1 })).toBe("in_progress");
  expect(at("in_progress", { slotWait: { at: "2026-12-23T00:00:00.000Z" } })).toBe("in_progress");
  expect(at("planning", asks)).toBe("review");
  expect(at("planning", { ...asks, running: true })).toBe("in_progress");
});

test("Tracking lists the soonest check first, cards without one last, and says the earliest", () => {
  const due = (dueAt: string, missedAt?: string) => ({ followUp: { dueAt, missedAt } });
  const list = [
    { ...tk("none", "planning", 0), ...eye }, { ...tk("mon", "review", 1), ...eye, ...due("2026-12-28T09:00:00.000Z") },
    { ...tk("sat", "backlog", 9), ...eye, ...due("2026-12-26T10:00:00.000Z") }, { ...tk("missed", "review", 2), ...eye, ...due("2026-12-01T10:00:00.000Z", "2026-12-02T10:00:00.000Z") },
  ];
  expect(columnOrder(list, "tracking")).toEqual(["sat", "mon", "none", "missed"]);
  expect(nextCheck(groupByColumn(list).get("tracking")!)).toBe("2026-12-26T10:00:00.000Z");
  expect(nextCheck([list[0], list[3]])).toBeNull();
  expect(columnNeighbours(columnOrder(list, "tracking"), "tracking", "mon", list)).toEqual({ prev: "sat", next: "none" });
  expect(nextInColumn(list, "sat")).toBe("mon");
});

test("moving a tracked card by hand to another place turns Tracking only off; a reorder where it shows doesn't", () => {
  const card = { ...tk("t", "planning", 0), ...eye };
  for (const to of ["planning", "backlog", "ready", "done"] as Status[]) expect(leavesTracking(card, to)).toBe(true);
  expect(leavesTracking({ ...card, running: true }, "ready")).toBe(false);
  expect(leavesTracking(tk("t", "planning", 0), "done")).toBe(false);
  expect(menuPick(card, "planning")).toBe("planning");
});

const zzz = (kind = "questions", until = "2026-12-24T09:00:00.000Z") => ({ attention: null, snoozed: { attention: { kind, since: "2026-12-23T00:00:00.000Z" }, until } });
const rests = (status: Status, extra: object = {}) => boardColumnOf({ ...tk("t", status, 0), ...zzz(), ...extra });

test("a snoozed question, blocked ticket, stuck main ticket and Planning ticket rest in the Tracking row", () => {
  expect(rests("review")).toBe("tracking");
  expect(rests("review", zzz("blocked"))).toBe("tracking");
  expect(rests("review", zzz("review"))).toBe("tracking");
  expect(rests("in_progress", { ...zzz("blocked"), main: true })).toBe("tracking");
  expect(rests("planning")).toBe("tracking");
  expect(rests("backlog")).toBe("tracking");
  // A ticket the user added to the family works: the main ticket itself still rests.
  expect(rests("planning", { main: true, familyWorking: 1 })).toBe("tracking");
});

test("a snoozed ticket that works stays in In Progress, a queued one in the queue, Done in Done; an ended snooze is back in Need me", () => {
  expect(rests("in_progress", { running: true })).toBe("in_progress");
  expect(rests("review", { running: true })).toBe("in_progress");
  expect(rests("review", { main: true, stepsRunning: 1, familyWorking: 1 })).toBe("in_progress");
  expect(rests("ready")).toBe("in_progress");
  expect(rests("in_progress", { slotWait: { at: "2026-12-23T00:00:00.000Z" } })).toBe("in_progress");
  expect(rests("done")).toBe("done");
  expect(rests("planning", { attention: zzz().snoozed.attention, snoozed: null })).toBe("review");
  expect(rests("review", { snoozed: null })).toBe("review");
});

test("the row's order takes the snooze's end or the check, whichever is first; without an end last", () => {
  const list = [
    { ...tk("never", "review", 0), ...zzz("questions", "9999-12-31T23:59:59.000Z") },
    { ...tk("check", "review", 1), ...eye, followUp: { dueAt: "2026-12-26T10:00:00.000Z" } },
    { ...tk("week", "review", 2), ...zzz("questions", "2026-12-31T09:00:00.000Z") },
    { ...tk("day", "planning", 3), ...zzz(), followUp: { dueAt: "2026-12-27T10:00:00.000Z" } },
  ];
  expect(columnOrder(list, "tracking")).toEqual(["day", "check", "week", "never"]);
  expect(nextCheck(list)).toBe("2026-12-26T10:00:00.000Z");
});

test("moving a snoozed card by hand ends its rest, also onto the tile of its own status", () => {
  const card = { ...tk("t", "planning", 0), ...zzz() };
  for (const to of ["planning", "backlog", "ready", "done"] as Status[]) expect(leavesTracking(card, to)).toBe(true);
});

test("a card shown in In Progress with another status, let go in that tile, changes nothing", () => {
  const card = { id: "a", order: 1 };
  // A feature in Review whose tasks work, one resting at the limit: queueing them would start a run nobody asked for.
  expect(staysPut({ ...card, status: "review", main: true, familyWorking: 1 }, "in_progress")).toBe(true);
  expect(staysPut({ ...card, status: "review", outcome: "limit", limit: { auto: true } }, "in_progress")).toBe(true);
  expect(staysPut({ ...card, status: "review", main: true, familyWorking: 1 }, "done")).toBe(false);
  // Real In Progress and queued cards still take a new order; a card from Need me still joins the queue.
  expect(staysPut({ ...card, status: "in_progress", running: true }, "in_progress")).toBe(false);
  expect(staysPut({ ...card, status: "ready" }, "in_progress")).toBe(false);
  expect(staysPut({ ...card, status: "review" }, "in_progress")).toBe(false);
});

test("a person who waits on a shared ticket leads Need me, also while its run works; a Done one stays done", () => {
  const maya = { kind: "share", label: "Maya waits", since: "2026-12-25T10:00:00.000Z" };
  const running = { ...tk("shared", "in_progress", 5), running: true, attention: maya };
  expect(needsMe(running)).toBe(true);
  expect(rests("in_progress", { running: true, attention: maya })).toBe("review");
  expect(columnOrder([tk("pinned", "review", 0, { pinnedAt: "2026-12-25T11:00:00.000Z" }), running], "review")[0]).toBe("shared");
  expect(needsMe({ ...tk("over", "done", 0), attention: maya })).toBe(false);
});
