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
const { useCardMoves } = await import("./useCardMoves");
const { until } = await import("../lib/pageWait");

/** The server: a Review card asks for a check, a Planning card for an answer, unless Tracking only is on. */
let saved: Ticket;
let sent: object[];
let hooks: { track: ReturnType<typeof useTracking>; move: ReturnType<typeof useCardMoves>["move"] };
let shown: Ticket[];
const original = api.updateTicket;
afterAll(() => { api.updateTicket = original; });
api.updateTicket = (async (_slug: string, _id: string, patch: any) => {
  sent.push(patch);
  const { tracking, ...rest } = patch;
  saved = { ...saved, ...rest, ...(tracking === undefined ? {} : { tracking: tracking ? { on: true, since: "x" } : null }) };
  const kind = { review: "review", planning: "reply" }[saved.status as string];
  return (saved = { ...saved, attention: kind && !saved.tracking ? { kind, label: "l", since: "x" } : null } as Ticket);
}) as unknown as typeof api.updateTicket;

function Page({ first }: { first: Ticket }) {
  const [tickets, setTickets] = useState([first]);
  const slugRef = useRef<string | null>("b");
  const base = { loadInbox() {}, loadTickets: async () => {}, setTickets, slugRef };
  const track = useTracking({ ...base, inbox: [], tickets });
  const { move } = useCardMoves({ ...base, live: { current: { tickets } } as any, slug: "b", tickets, track });
  hooks = { track, move };
  shown = tickets;
  return createElement(Toaster);
}
let root: ReturnType<typeof createRoot> | undefined;
beforeEach(() => { undoLatest(); root?.unmount(); document.body.innerHTML = ""; sent = []; });
function open(status: Status, tracked = true) {
  saved = { id: "t", title: "Refund", status, order: 3, tracking: tracked ? { on: true, since: "x" } : null, attention: null } as unknown as Ticket;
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
  expect(sent).toEqual([{ status: "backlog", order: 1, tracking: false }, { status: "planning", order: 3, tracking: true }]);
});

test("picking Need me in a move list is Bring back", async () => {
  open("planning");
  void hooks.move("t", "review");
  await says("Back in Need me");
  expect(sent).toEqual([{ tracking: false }]);
});
