// Messages of one huddle show as one box in a ticket's chat: while they wait, when they weren't sent, and once read.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, test } from "bun:test";
import type { QueuedMessage, SessionEntry, Ticket } from "../../lib/api";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
Object.assign(globalThis, { EventSource: class extends EventTarget { close() {} } });

let entries: SessionEntry[] = [];
/** Send (POST) and Discard (DELETE) as they reach the board, with what it answers. */
let calls: string[] = [];
let answer: (call: string) => Response | Promise<Response> = () => Response.json({});
globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
  const u = new URL(String(url), "http://localhost:4000");
  const queued = /\/queued\/(\w+)$/.exec(u.pathname);
  if (queued) {
    const call = `${init?.method} ${queued[1]}`;
    calls.push(call);
    return answer(call);
  }
  if (/\/files|\/outputs/.test(u.pathname)) return Response.json([]);
  if (u.pathname.endsWith("/status")) return Response.json(null);
  return Response.json({ runs: [], files: [], options: [], start: 0, entries });
}) as unknown as typeof fetch;

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { Chat } = await import("./Chat");
const { WaitingHuddle } = await import("../huddle/HuddleDigest");
let root: ReturnType<typeof createRoot> | null = null;
let errors: string[] = [];
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = "";
  entries = []; calls = []; errors = [];
  answer = () => Response.json({});
});
afterAll(() => GlobalRegistrator.unregister());

const at = (min: number) => new Date(Date.UTC(2026, 11, 24, 8, min)).toISOString();
const waits = (id: string, text: string, huddle = "h1", state = "queued") =>
  ({ id, text: `${text}\n\n<ckanban-context note="huddle" huddle="${huddle}">\nReply there.\n</ckanban-context>`, peer: true, state, at: at(30) }) as unknown as QueuedMessage;
const read = (uuid: string, min: number, text: string, huddleId = "h1") => ({ uuid, role: "user", kind: "text", text, at: at(min), huddleId }) as SessionEntry;
const reply = (uuid: string, min: number) => ({ uuid, role: "assistant", kind: "text", text: `${uuid}.`, at: at(min) }) as SessionEntry;

const ticket = (more: object) => ({ id: "t_1", title: "Cake page", status: "in_progress", sessionId: "s", body: "", ...more }) as Ticket;
const draw = (t: Ticket) => act(async () => root!.render(createElement(Chat, { slug: "board", ticket: t, tickets: [t], onOpenTicket: () => {}, onError: (m: string) => { errors.push(m); } })));
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 50)); });
async function show(more: object) {
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await draw(ticket(more));
  await settle();
}
const boxes = () => [...document.querySelectorAll<HTMLElement>(".huddle-digest")];
const heads = () => boxes().map((b) => b.querySelector("summary")!.textContent!.replace(/\s+/g, " ").trim());
const button = (name: string) => [...document.querySelectorAll<HTMLButtonElement>(".hdg-wrap button")].find((b) => b.textContent === name)!;
const press = async (name: string) => { await act(async () => { button(name).click(); }); await settle(); };

test("two waiting messages from one huddle are one box, with every message and each sender once", async () => {
  await show({ running: true, queued: [waits("q1", "[#11] @mila: Price is missing.\n[#12] @mila: @main add it."), waits("q2", "(2 earlier messages left out)\n[#13] @otto: Works on my phone.\n[#14] @mila: Good.")] });
  expect(boxes().length).toBe(1);
  expect(heads()[0]).toContain("Huddle· 4 messages· from @mila, @otto");
  expect(heads()[0]).toMatch(/Waiting · .+ reads this at its next step$/);
  const text = boxes()[0].textContent!;
  const order = ["Price is missing.", "@main add it.", "(2 earlier messages left out)", "Works on my phone.", "Good."].map((s) => text.indexOf(s));
  expect(order.every((n, i) => n >= 0 && (i === 0 || n > order[i - 1]))).toBe(true);
  expect(text).not.toContain("Reply there");
});

test("two huddles stay two boxes, and so do waiting and not sent messages", async () => {
  await show({ running: true, queued: [waits("q1", "[#1] @mila: a"), waits("q2", "[#1] @otto: b", "h2"), waits("q3", "[#2] @mila: c")] });
  expect(heads().map((h) => h.slice(0, 20))).toEqual(["Huddle· 2 messages· ", "Huddle· 1 message· f"]);
  await draw(ticket({ queued: [waits("q1", "[#1] @mila: a"), waits("q3", "[#2] @mila: c", "h1", "unsent")] }));
  expect(boxes().length).toBe(2);
  expect(heads()[1]).toContain("Not sent · ");
  expect(document.querySelectorAll(".hdg-wrap").length).toBe(1);
});

test("an open box stays open when another message joins it", async () => {
  await show({ running: true, queued: [waits("q1", "[#1] @mila: a")] });
  const before = boxes()[0] as HTMLDetailsElement;
  before.open = true;
  await draw(ticket({ running: true, queued: [waits("q1", "[#1] @mila: a"), waits("q2", "[#2] @otto: b")] }));
  expect(boxes().length === 1 && boxes()[0] === before).toBe(true);
  expect(before.open).toBe(true);
});

const unsent = () => [waits("q1", "[#1] @mila: a", "h1", "unsent"), waits("q2", "[#2] @otto: b", "h1", "unsent"), waits("q3", "[#3] @mila: c", "h1", "unsent")];

test("Send and Discard reach every message, in order, one after another", async () => {
  await show({ queued: unsent() });
  // The next one waits for the answer to the one before.
  let first!: (r: Response) => void;
  answer = (c) => (c === "POST q1" ? new Promise<Response>((r) => { first = r; }) : Response.json({}));
  await press("Send");
  expect(calls).toEqual(["POST q1"]);
  expect(button("Send").disabled && button("Discard").disabled).toBe(true);
  first(Response.json({}));
  await settle();
  expect(calls).toEqual(["POST q1", "POST q2", "POST q3"]);
  calls = [];
  await press("Discard");
  expect(calls).toEqual(["DELETE q1", "DELETE q2", "DELETE q3"]);
  expect(errors).toEqual([]);
});

test("a failed Send shows the error and loses nothing: the rest stay in the box, in order", async () => {
  await show({ queued: unsent() });
  answer = (c) => (c === "POST q2" ? Response.json({ error: "the run is stopping" }, { status: 409 }) : Response.json({}));
  await press("Send");
  expect(calls).toEqual(["POST q1", "POST q2"]);
  expect(errors).toEqual(["the run is stopping"]);
  // The board puts the one that failed back at the end of its list.
  const [, two, three] = unsent();
  await draw(ticket({ queued: [three, two] }));
  expect([...document.querySelectorAll(".hdg-who")].map((e) => e.textContent)).toEqual(["[#2] @otto", "[#3] @mila"]);
  expect(button("Send").disabled).toBe(false);
  answer = () => Response.json({});
  calls = [];
  await press("Send");
  expect(calls).toEqual(["POST q2", "POST q3"]);
});

test("read messages of one huddle are one box only while nothing stands between them", async () => {
  entries = [reply("r0", 0), read("a", 1, "[#1] @mila: a"), read("b", 2, "[#2] @otto: b"), reply("r1", 3), read("c", 4, "[#3] @mila: c"), read("d", 5, "[#1] @otto: d", "h2"),
    // More than an hour later a time line stands between them.
    read("e", 6, "[#4] @mila: e"), read("f", 90, "[#5] @mila: f")];
  await show({});
  expect(heads().map((h) => h.replace(/ago$/, "").slice(0, 18))).toEqual(["Huddle· 2 messages", "Huddle· 1 message·", "Huddle· 1 message·", "Huddle· 1 message·", "Huddle· 1 message·"]);
  expect(boxes()[0].textContent).toContain("[#2] @otto");
});

test("a board line between two read messages keeps them apart; a new one joins the box it follows", async () => {
  entries = [reply("r0", 0), read("a", 1, "[#1] @mila: a"), read("b", 5, "[#2] @otto: b")];
  await show({ boardNotes: [{ at: at(3), ticketId: "t_2", text: "A task ended." }] });
  expect(boxes().length).toBe(2);
  await draw(ticket({ boardNotes: [] }));
  expect(heads()[0]).toContain("2 messages· from @mila, @otto");
});

test("an AI that can't be reached mid-turn reads them after its turn", async () => {
  root = createRoot(document.body.appendChild(document.createElement("div")));
  const box = { key: "k", state: "queued" as const, messages: [{ id: "q1", text: "[#1] @mila: a" }] };
  const none = async () => {};
  await act(async () => root!.render(createElement(WaitingHuddle, { box, ai: "@codex", steer: false, stopping: false, onSend: none, onDiscard: none, onError: () => {} })));
  expect(heads()[0]).toMatch(/Waiting · @codex reads this after its current turn$/);
});
