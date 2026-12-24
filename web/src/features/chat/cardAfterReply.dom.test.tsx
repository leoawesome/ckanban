// Every card that comes with a reply (CARDS in ChatParts.tsx) is drawn after the last reply of its turn, in the real chat.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, mock, test } from "bun:test";
import type { SessionEntry, Ticket } from "../../lib/api";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
const sources: any[] = [];
Object.assign(globalThis, { EventSource: class extends EventTarget { onmessage?: (e: { data: string }) => void; constructor() { super(); sources.push(this); } close() {} } });
let entries: Partial<SessionEntry>[] = [];
globalThis.fetch = (async (url: unknown) => String(url).match(/\/files|\/outputs/) ? Response.json([])
  : String(url).includes("/status") ? Response.json(null)
  : Response.json({ runs: [], files: [], options: [], start: 0, entries })) as unknown as typeof fetch;

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { Chat } = await import("./Chat");
const root = createRoot(document.body.appendChild(document.createElement("div")));
afterAll(() => {
  act(() => root.unmount());
  return GlobalRegistrator.unregister();
});

const at = (min: number) => new Date(Date.UTC(2026, 11, 24, 8, min)).toISOString();
const say = (uuid: string, min: number, more: object = {}, role = "assistant") => ({ uuid, role, kind: "text", text: `${uuid}.`, at: at(min), ...more }) as SessionEntry;
const form = (uuid: string, min: number) => say(uuid, min, { text: "", questions: [
  { question: `${uuid}?`, options: [{ label: "A", recommended: true }, { label: "B" }] }, { question: "Which size?", options: [{ label: "S" }, { label: "L" }] }] });
const card = (uuid: string, min: number) => say(uuid, min, { text: "", proposal: { title: uuid, description: "Words" } });

let n = 0;
/** Draws the chat (a new ticket, unless `id` says to go on with that one) and says what shows, in order. */
async function shown(list: SessionEntry[], ticket: Partial<Ticket> = {}): Promise<string[]> {
  entries = list;
  const t = { id: `t_${++n}`, title: "Test", status: "planning", sessionId: "s", body: "", ...ticket } as Ticket;
  await act(async () => root.render(createElement(Chat, { slug: "board", ticket: t, tickets: [t], onOpenTicket: () => {}, onError: () => {} })));
  return rows();
}
const rows = () => [...document.querySelectorAll(".chat-log .turn, .chat-log .me-wrap, .chat-log .chat-note")].map((el) =>
  el.querySelector(".qcard") ? "form" : el.querySelector(".proposal") ? "card" : el.querySelector(".md")?.textContent?.trim() ?? el.textContent!);

test("a form comes after the reply that explains it", async () => {
  expect(await shown([say("ask", 0, {}, "user"), say("intro", 1), form("f", 2), say("explains", 3)])).toEqual(["ask.", "intro.", "explains.", "form"]);
  // The turn's face and name stay on its first row.
  expect([...document.querySelectorAll(".chat-log .turn")].map((t) => t.classList.contains("start"))).toEqual([true, false, false]);
});

test("a turn that is only a form keeps its name line, also with nothing but a result line after it", async () => {
  expect(await shown([say("ask", 0, {}, "user"), form("f", 1), say("r", 2, { text: 'CKANBAN_RESULT: {"status":"questions","prUrl":null,"summary":"x"}' })])).toEqual(["ask.", "form"]);
  expect(document.querySelector(".chat-log .turn")!.classList.contains("start")).toBe(true);
});

test("two cards of one turn keep their order; an answered one stays in its own turn", async () => {
  expect(await shown([say("ask", 0, {}, "user"), form("f", 1), card("c", 2), say("closing", 3), say("answer", 4, {}, "user"), say("thanks", 5)]))
    .toEqual(["ask.", "closing.", "form", "card", "answer.", "thanks."]);
});

test("text and card in one message: the text stays where it was said", async () => {
  expect(await shown([say("ask", 0, {}, "user"), { ...card("c", 1), text: "with card." }, say("closing", 2)])).toEqual(["ask.", "with card.", "closing.", "card"]);
});

test("what is typed in a card stays, field and cursor, while the closing reply is written and saved", async () => {
  const id = "t_typed";
  const keys = say("k", 1, { text: "", keys: { reason: "To sign in", keys: [{ envName: "KEY", label: "Key" }] } });
  const start = [say("ask", 0, {}, "user"), say("intro", 1), keys];
  await shown(start, { id });
  const field = document.querySelector<HTMLInputElement>(".keys-box input")!;
  field.focus();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "half typ");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const order = () => [...document.querySelectorAll(".chat-log .turn")].map((t) => t.querySelector(".keys-box") ? "box" : t.querySelector(".md")?.textContent?.trim());
  const same = () => [document.querySelector(".keys-box input") === field, field.value, document.activeElement === field];
  const send = (e: object) => act(async () => { for (const s of sources) s.onmessage?.({ data: JSON.stringify({ profile: "board", id, ...e }) }); });
  await send({ type: "draft", text: "Writing" });
  expect(order()).toEqual(["intro.", "Writing", "box"]);
  expect(same()).toEqual([true, "half typ", true]);
  entries = [...start, say("closing", 2)];
  await send({ type: "draft", text: "", final: "closing." });
  await act(async () => { await new Promise((r) => setTimeout(r, 900)); });
  expect(order()).toEqual(["intro.", "closing.", "box"]);
  expect(same()).toEqual([true, "half typ", true]);
});
