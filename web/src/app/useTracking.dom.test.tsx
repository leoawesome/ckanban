import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, beforeEach, expect, test } from "bun:test";
import type { Status, Ticket } from "../lib/api";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
afterAll(() => GlobalRegistrator.unregister());
const { createElement, useRef, useState } = await import("react");
const { createRoot } = await import("react-dom/client");
const { flushSync } = await import("react-dom");
const { api } = await import("../lib/api");
const { Toaster, undoLatest } = await import("../components/toast");
const { boardColumnOf } = await import("../features/board/columns");
const { useTracking } = await import("./useTracking");
const { useSnooze } = await import("./useSnooze");
const { useCardMoves } = await import("./useCardMoves");
const { until } = await import("../lib/pageWait");

/** The server: a Review card asks for a check, a Planning card for an answer, unless Tracking only is on. */
let saved: Ticket;
let sent: object[];
const live = { current: {} };
let hooks: { track: ReturnType<typeof useTracking>; bringBack: ReturnType<typeof useSnooze>["bringBack"]; move: ReturnType<typeof useCardMoves>["move"] };
let shown: Ticket[];
const original = api.updateTicket;
afterAll(() => { api.updateTicket = original; });
api.updateTicket = (async (_slug: string, _id: string, patch: any) => {
  sent.push(patch);
  const { tracking, ...rest } = patch;
  // A real change of status ends the snooze; the same status again doesn't.
  if (rest.status && rest.status !== saved.status) snooze = null;
  saved = { ...saved, ...rest, ...(tracking === undefined ? {} : { tracking: tracking ? { on: true, since: "x" } : null }) };
  return view();
}) as unknown as typeof api.updateTicket;
const LATER = new Date(Date.now() + 5 * 3600_000).toISOString();
/** Until when the ticket is snoozed; Tracking only hides it, as on the server. */
let snooze: string | null = null;
const view = () => {
  const kind = { review: "review", planning: "reply" }[saved.status as string];
  const asks = kind && !saved.tracking ? { kind, label: "l", since: "x" } : null;
  return (saved = { ...saved, attention: snooze ? null : asks, snoozed: snooze && asks ? { attention: asks, until: snooze } : null } as Ticket);
};
const snoozeCalls = { snooze: api.snooze, unsnooze: api.unsnooze };
afterAll(() => { Object.assign(api, snoozeCalls); });
api.unsnooze = async () => { sent.push({ snooze: false }); snooze = null; return view(); };
api.snooze = async (_s, _i, body = {}) => { sent.push({ snooze: Object.keys(body)[0] }); snooze = LATER; return view(); };

function Page({ first }: { first: Ticket }) {
  const [tickets, setTickets] = useState([first]);
  const slugRef = useRef<string | null>("b");
  const base = { loadInbox() {}, loadTickets: async () => {}, setTickets, slugRef };
  const track = useTracking({ ...base, inbox: [], tickets });
  const { bringBack } = useSnooze({ ...base, profileName: "B", setInbox() {}, setSnoozed() {}, slug: "b", snoozed: [], tickets, track });
  const { move } = useCardMoves({ ...base, live: Object.assign(live, { current: { tickets } }) as any, slug: "b", tickets, bringBack });
  hooks = { track, move, bringBack };
  shown = tickets;
  return createElement(Toaster);
}
let root: ReturnType<typeof createRoot> | undefined;
beforeEach(() => { undoLatest(); root?.unmount(); document.body.innerHTML = ""; sent = []; snooze = null; });
function open(status: Status, tracked = true, snoozed = false) {
  saved = { id: "t", title: "Refund", status, order: 3, tracking: tracked ? { on: true, since: "x" } : null, attention: null } as unknown as Ticket;
  if (snoozed) { snooze = LATER; view(); }
  root = createRoot(document.body.appendChild(document.createElement("div")));
  flushSync(() => root!.render(createElement(Page, { first: saved })));
}
const place = () => boardColumnOf(shown[0]);
const says = (text: string) => until(() => [...document.querySelectorAll(".toast")].some((t) => t.textContent!.includes(text)));
const undo = () => flushSync(() => [...document.querySelectorAll<HTMLButtonElement>(".toast-action")].pop()!.click());

for (const [status, back, label] of [["planning", "review", "Need me"], ["review", "review", "Need me"], ["backlog", "backlog", "Backlog"]] as const) {
  test(`Bring back takes a ${status} card to ${label} and says so; Undo puts it back in Tracking`, async () => {
    open(status);
    expect(place()).toBe("tracking");
    void hooks.track("b", "t", false);
    await says(`Back in ${label}`);
    expect(place()).toBe(back);
    undo();
    await until(() => place() === "tracking");
    expect(sent).toEqual([{ tracking: false }, { tracking: true }]);
  });
}

test("turning it on moves the card to Tracking with a message and Undo", async () => {
  open("review", false);
  void hooks.track("b", "t", true);
  await says("Moved to Tracking");
  expect(place()).toBe("tracking");
  undo();
  await until(() => place() === "review");
});

test("a move by hand turns Tracking only off in the same save, and its Undo turns it on again", async () => {
  open("planning");
  void hooks.move("t", "backlog", 1);
  await says("Moved to Backlog: Refund");
  expect(place()).toBe("backlog");
  undo();
  await until(() => place() === "tracking");
  expect(sent).toEqual([{ status: "backlog", order: 1, tracking: false }, { status: "planning", sawStatus: "backlog", order: 3, tracking: true }]);
});

test("picking Need me in a move list is Bring back", async () => {
  open("planning");
  void hooks.move("t", "review");
  await says("Back in Need me");
  expect(sent).toEqual([{ tracking: false }]);
});

for (const status of ["review", "planning"] as const) {
  test(`Unsnooze brings a ${status} card back to Need me at once and says so; Undo rests it until the same end`, async () => {
    open(status, false, true);
    expect(place()).toBe("tracking");
    flushSync(() => void hooks.bringBack("b", "t"));
    expect(place()).toBe("review");
    await says("Back in Need me: Refund");
    undo();
    await until(() => place() === "tracking");
    expect(sent).toEqual([{ snooze: false }, { snooze: "hours" }]);
    expect(shown[0].snoozed?.until).toBe(LATER);
  });
}

test("Need me picked in a move list for a snoozed card is Unsnooze, and keeps its status", async () => {
  open("planning", false, true);
  void hooks.move("t", "review");
  await says("Back in Need me");
  expect(sent).toEqual([{ snooze: false }]);
  expect(shown[0].status).toBe("planning");
});

test("a snoozed card dropped on its own status's tile is snoozed no more; Undo rests it again", async () => {
  open("planning", false, true);
  void hooks.move("t", "planning", 1);
  await says("Moved to Need me: Refund");
  expect(place()).toBe("review");
  undo();
  await until(() => place() === "tracking" && sent.length === 4);
  expect(sent).toEqual([{ snooze: false }, { status: "planning", sawStatus: "planning", order: 1 }, { status: "planning", sawStatus: "planning", order: 3 }, { snooze: "hours" }]);
});

test("a snoozed card moved to another tile needs no call of its own; Undo rests it again", async () => {
  open("review", false, true);
  void hooks.move("t", "backlog", 1);
  await says("Moved to Backlog: Refund");
  expect(place()).toBe("backlog");
  undo();
  await until(() => place() === "tracking" && sent.length === 3);
  expect(sent).toEqual([{ status: "backlog", order: 1 }, { status: "review", order: 3 }, { snooze: "hours" }]);
});

test("both tracked and snoozed: Bring back ends both", async () => {
  open("review", true, true);
  void hooks.bringBack("b", "t");
  await says("Back in Need me");
  expect(sent).toEqual([{ tracking: false }, { snooze: false }]);
  expect(place()).toBe("review");
});

test("Undo of switching Tracking only on for a snoozed card keeps the snooze", async () => {
  open("review", false, true);
  void hooks.track("b", "t", true);
  await says("Moved to Tracking");
  undo();
  await until(() => !shown[0].tracking && !!shown[0].snoozed);
  expect(sent).toEqual([{ tracking: true }, { tracking: false }]);
});
