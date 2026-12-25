import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, mock, test } from "bun:test";
import type { Ticket } from "../../lib/api";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
Object.assign(globalThis, { EventSource: class extends EventTarget { close() {} } });
const at = (min: number) => new Date(Date.UTC(2026, 11, 24, 8, min)).toISOString();
globalThis.fetch = (async (url: unknown) => String(url).match(/\/files|\/outputs/) ? Response.json([])
  : String(url).includes("/status") ? Response.json({ error: "none" }, { status: 400 })
  : Response.json({ runs: [], files: [], options: [], start: 0, entries: [{ role: "assistant", kind: "text", uuid: "a", text: "Started.", at: at(1) }] })) as unknown as typeof fetch;

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { Chat } = await import("./Chat");
const root = createRoot(document.body.appendChild(document.createElement("div")));
afterAll(() => {
  act(() => root.unmount());
  return GlobalRegistrator.unregister();
});

const run = (from: number) => ({ kind: "card", from: at(from) });
const late = (ticketId: string, from: number) => ({ at: at(from + 20), ticketId, text: `Late since ${from}.`, late: at(from), guess: null });
const lines = async (ticket: Partial<Ticket>, tasks: Partial<Ticket>[] = []) => {
  const t = { title: "Test", status: "in_progress", sessionId: "s", ...ticket } as Ticket;
  const all = [t, ...tasks.map((x) => ({ title: "Task", status: "in_progress", parentId: t.id, tool: true, ...x }) as Ticket)];
  await act(async () => root.render(createElement(Chat, { slug: "board", ticket: t, tickets: all, onOpenTicket: () => {}, onError: () => {} })));
  return [...document.querySelectorAll(".late-note p:first-child")].map((p) => p.textContent);
};

test("the late note is there only while the run it is about works", async () => {
  const id = "own";
  const meeting = { at: at(25), ticketId: id, text: "The meeting ended.", huddleId: "h" };
  const boardNotes = [late(id, 0), meeting];
  expect(await lines({ id, running: true, boardNotes, finishTime: run(0) })).toEqual(["Late since 0."]);
  // Over: only the late note goes.
  expect(await lines({ id, boardNotes, finishTime: null })).toEqual([]);
  expect(document.body.textContent).toContain("The meeting ended.");
  // A second run: the first one's note stays away, its own shows.
  expect(await lines({ id, running: true, boardNotes, finishTime: run(40) })).toEqual([]);
  expect(await lines({ id, running: true, boardNotes: [...boardNotes, late(id, 40)], finishTime: run(40) })).toEqual(["Late since 40."]);
  // A short restart: the run is cut off, its time is kept.
  expect(await lines({ id, running: false, boardNotes, finishTime: run(0) })).toEqual(["Late since 0."]);
});

test("a task's late note in its main ticket's chat follows the task's run", async () => {
  const main = { id: "main", main: true, boardNotes: [late("one", 0), late("two", 5), late("gone", 5)] };
  expect(await lines(main, [{ id: "one", running: true, finishTime: run(0) }, { id: "two", running: true, finishTime: run(5) }])).toEqual(["Late since 0.", "Late since 5."]);
  expect(await lines(main, [{ id: "one", status: "done", finishTime: null }, { id: "two", running: true, finishTime: run(5) }])).toEqual(["Late since 5."]);
});
