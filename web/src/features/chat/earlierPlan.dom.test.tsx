// An earlier plan with a newer one below it folds to one line (foldsEarlier in family/proposalState.ts), in the real chat.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import type { SessionEntry, Ticket } from "../../lib/api";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
Object.assign(globalThis, { EventSource: class extends EventTarget { close() {} } });
let entries: SessionEntry[] = [];
const writes: { url: string; action: string }[] = [];
let ticket: Ticket;
globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
  if (String(url).includes("/proposal-cards/")) {
    writes.push({ url: String(url).split("/").at(-1)!, action: JSON.parse(String(init!.body)).action });
    return Response.json(ticket);
  }
  return String(url).match(/\/files|\/outputs/) ? Response.json([])
    : String(url).includes("/status") ? Response.json(null)
    : Response.json({ runs: [], files: [], options: [], start: 0, entries });
}) as unknown as typeof fetch;

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { Chat } = await import("./Chat");
const root = createRoot(document.body.appendChild(document.createElement("div")));
afterAll(() => {
  act(() => root.unmount());
  return GlobalRegistrator.unregister();
});
beforeEach(() => { writes.length = 0; });

const at = (min: number) => new Date(Date.UTC(2026, 11, 24, 8, min)).toISOString();
const say = (uuid: string, min: number, more: object = {}, role = "assistant") => ({ uuid, role, kind: "text", text: `${uuid}.`, at: at(min), ...more }) as SessionEntry;
const plan = (n: number, proposal: object = { title: `Plan ${n}`, description: `Text ${n}` }) => [say(`ask${n}`, n * 2, {}, "user"), say(`p${n}`, n * 2 + 1, { text: "", proposal })];
const wrote = (n: number, more: object = {}) => ({ title: `Plan ${n}`, body: `Text ${n}`, cardWrite: { uuid: `p${n}`, before: { title: "Mine", body: "" }, original: { title: "Mine", body: "" }, ...more } });

let id = 0;
async function draw(list: SessionEntry[], more: object, fresh = true): Promise<void> {
  entries = list;
  if (fresh) id++;
  ticket = { id: `t_${id}`, title: "Test", status: "planning", sessionId: "s", body: "", ...more } as unknown as Ticket;
  await act(async () => root.render(createElement(Chat, { slug: "board", ticket, tickets: [ticket], onOpenTicket: () => {}, onError: () => {} })));
}
const LINE = "Earlier plan. A newer plan is below. Show this one";
/** Each plan as it shows, in order: "folded", or its title with its buttons (* the filled one). */
const plans = () => [...document.querySelectorAll<HTMLElement>(".earlier-plan, .ticket-proposal")].map((el) => el.matches(".earlier-plan")
  ? el.textContent === LINE ? "folded" : el.textContent!
  : [el.querySelector(".proposal-title")?.textContent, ...[...el.querySelectorAll("button")].map((b) => b.firstChild!.textContent + (b.matches(".primary") ? "*" : ""))].join(" | "));
const show = async (i = 0) => act(async () => document.querySelectorAll<HTMLButtonElement>(".earlier-plan button")[i].click());

test("two plans: the replaced one is one line; Show this one opens it with a plain Update ticket", async () => {
  await draw([...plan(1), ...plan(2)], wrote(2));
  expect(plans()).toEqual(["folded", "Plan 2 | Start work* | Undo"]);
  await show();
  expect(plans()).toEqual(["Plan 1 | Update ticket", "Plan 2 | Start work* | Undo"]);
  // The keyboard goes along to the card.
  expect(document.activeElement?.querySelector(".proposal-title")?.textContent).toBe("Plan 1");
  await act(async () => [...document.querySelectorAll<HTMLButtonElement>(".ticket-proposal .btn")].find((b) => b.textContent === "Update ticket")!.click());
  expect(writes).toEqual([{ url: "p1", action: "write" }]);
  // Written, then undone: the opened card stays open.
  await draw(entries, wrote(1), false);
  expect(plans()).toEqual(["Plan 1 | Undo", expect.stringContaining("Plan 2")]);
  await draw(entries, { ...wrote(2), cardWrite: { undone: "p1" } }, false);
  expect(plans()[0]).toBe("Plan 1 | Update ticket");
});

test("three plans: both replaced ones fold, each opens by itself; on a main ticket in Review too", async () => {
  await draw([...plan(1), ...plan(2), ...plan(3)], wrote(3));
  expect(plans()).toEqual(["folded", "folded", "Plan 3 | Start work* | Undo"]);
  await show(1);
  expect(plans().slice(0, 2)).toEqual(["folded", "Plan 2 | Update ticket"]);
  await draw([...plan(1), ...plan(2)], { ...wrote(2), main: true, status: "review", outcome: "done" });
  expect(plans()).toEqual(["folded", "Plan 2"]);
});

test("one plan never folds, also not when it isn't written", async () => {
  await draw(plan(1), { body: "My own words", cardWrite: { skipped: { uuid: "p1", why: "edited" } } });
  expect(plans()).toEqual(["Plan 1 | Start work* | Update ticket"]);
});

test("a newer card that changes only the title or the family: the older text is still the plan, so it stays, with a plain button", async () => {
  await draw([...plan(1), ...plan(2, { title: "New name" })], { title: "New name", body: "Text 1", cardWrite: { uuid: "p2", before: { title: "Plan 1", body: "Text 1" } } });
  expect(plans()).toEqual(["Plan 1 | Update ticket", "New name | Start work* | Undo"]);
  await draw([...plan(1, { title: "Plan 1", description: "Text 1", partOf: "t_a" }), ...plan(2, { partOf: null })], { title: "Plan 1", body: "Text 1" });
  expect(plans()[0]).toBe("Plan 1 | Update ticket");
});

test("a replaced card that only named the ticket has no text to keep: it folds", async () => {
  await draw([...plan(1, { title: "First name" }), ...plan(2)], wrote(2));
  expect(plans()[0]).toBe("folded");
});

test("a follow-up card on a finished ticket stays as it is", async () => {
  await draw([...plan(1), ...plan(2)], { ...wrote(2), status: "done", outcome: "done", runCount: 1, sessionStarted: true });
  expect(document.querySelectorAll(".earlier-plan")).toHaveLength(0);
  expect(plans()[0]).toBe("Plan 1 | Start follow-up* | Replace this ticket instead");
});

test("undone: the older card, whose text is back, is open; restored to the first words: the older one folds, the newest never", async () => {
  await draw([...plan(1), ...plan(2)], { title: "Plan 1", body: "Text 1", cardWrite: { undone: "p2", original: { title: "Mine", body: "" } } });
  expect(plans()).toEqual(["Plan 1", "Plan 2 | Start work* | Update ticket | Restore original"]);
  await draw([...plan(1), ...plan(2)], { title: "Mine", body: "", cardWrite: { undone: "p2", restored: true, original: { title: "Mine", body: "" } } });
  expect(plans()).toEqual(["folded", "Plan 2 | Start work* | Update ticket"]);
});

for (const [name, anchors, start, end] of [
  ["Safari: a plan that folds above what he reads takes its height off the scroll place", false, -500, 640],
  ["Safari: a plan that folds in view leaves the scroll place", false, 50, 900],
  ["a browser that holds the place itself is left alone", true, -500, 900],
] as const) {
  test(name, async () => {
    const proto = HTMLElement.prototype, height = Object.getOwnPropertyDescriptor(proto, "offsetHeight")!, rect = proto.getBoundingClientRect, css = Object.getOwnPropertyDescriptor(globalThis, "CSS")!;
    Object.defineProperty(proto, "offsetHeight", { configurable: true, get(this: HTMLElement) { return this.matches(".earlier-plan") ? 40 : this.matches(".ticket-proposal") ? 300 : 0; } });
    proto.getBoundingClientRect = function (this: HTMLElement) { return { ...new DOMRect(0, this.matches(".earlier-plan, .ticket-proposal") ? start : 0, 0, 0), top: this.matches(".earlier-plan, .ticket-proposal") ? start : 0 } as DOMRect; };
    Object.defineProperty(globalThis, "CSS", { configurable: true, value: { escape: CSS.escape, supports: () => anchors } });
    try {
      // Plan 1 stands, its text in the ticket; then the ticket says plan 2's.
      await draw([...plan(1), ...plan(2)], wrote(1));
      expect(plans()[0]).toBe("Plan 1 | Undo");
      const log = document.querySelector<HTMLElement>(".chat-log")!;
      log.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, bubbles: true }));
      let top = 900;
      Object.defineProperty(log, "scrollTop", { configurable: true, get: () => top, set: (v: number) => { if (v) top = v; } });
      await draw(entries, wrote(2), false);
      expect(plans()[0]).toBe("folded");
      expect(top).toBe(end);
    } finally {
      Object.defineProperty(proto, "offsetHeight", height);
      proto.getBoundingClientRect = rect;
      Object.defineProperty(globalThis, "CSS", css);
    }
  });
}
