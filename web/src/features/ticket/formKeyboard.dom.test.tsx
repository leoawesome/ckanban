// A form that arrives takes the keyboard only when nobody is using it. The real panel, chat and message box.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, mock, setSystemTime, test } from "bun:test";
import type { Profile, Ticket } from "../../lib/api";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, EventSource: class { close() {} addEventListener() {} } });
afterAll(() => GlobalRegistrator.unregister());
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { TicketDrawer } = await import("./TicketDrawer");
const { QuestionsForm } = await import("./QuestionsForm");

const at = "2026-12-01T00:00:00.000Z";
const later = Date.parse("2026-12-25T10:00:00Z");
const questions = [{ question: "Which logo?", multiSelect: false, options: [{ label: "Delete the logo" }, { label: "Keep both" }] }];
let sent: string[] = [];
let updates: { id: string; status?: string }[] = [];
let root: ReturnType<typeof createRoot>;
globalThis.fetch = (async (url: string, init?: RequestInit) => {
  if (init?.method === "PATCH") {
    const id = url.split("/tickets/")[1];
    updates.push({ id, status: JSON.parse(String(init.body)).status });
    return Response.json({});
  }
  if (!url.includes("/conversation")) return new Response("", { status: 404 });
  return Response.json({ runs: [], files: [], options: [], start: 0, total: 1, entries: [{ role: "user", kind: "text", uuid: "u1", text: "Hello", at }] });
}) as unknown as typeof fetch;

beforeEach(() => {
  sent = [];
  updates = [];
  window.happyDOM.setInnerWidth(1280);
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(async () => { await act(async () => root.unmount()); document.body.innerHTML = ""; localStorage.clear(); setSystemTime(); });

/** A ticket panel with a message box; `form` puts the question form in its chat. `beside` is drawn after the panel. */
const draw = (form: boolean, beside: ReturnType<typeof createElement> | null = null, more: object = {}) => act(async () => root.render(createElement("div", null,
  createElement("aside", { role: "dialog", className: "panel", tabIndex: -1 },
    form ? createElement(QuestionsForm, { questions, answered: false, disabled: false, onSubmit: (t: string) => { sent.push(t); }, ...more }) : null,
    createElement("textarea", { className: "box" })),
  beside)));
const el = (s: string) => document.querySelector<HTMLElement>(s)!;
const enter = (s: string, words = "") => act(async () => {
  el(s).focus();
  (el(s) as HTMLTextAreaElement).value = words;
});
/** Presses a key where the keyboard stands; a digit lands in a field like the browser does it. */
const press = (key: string) => act(async () => {
  const to = document.activeElement as HTMLTextAreaElement;
  const go = to.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  if (go && to.matches("input, textarea") && key.length === 1) to.value += key;
});
const value = (s: string) => (el(s) as HTMLTextAreaElement).value;
const windowWith = (className: string, role?: string) => createElement("div", { className, role }, createElement("input", { className: "other" }), createElement("button", { className: "press" }, "Go"));

test("words in the message box: the form that arrives leaves the keyboard, and 2 is typed", async () => {
  setSystemTime(later);
  await draw(false);
  await enter(".box", "we need ");
  setSystemTime(later + 60_000);
  await draw(true);
  await press("2");
  expect(sent).toEqual([]);
  expect(value(".box")).toBe("we need 2");
});

for (const [name, className, role] of [["New ticket or the command bar", "overlay", undefined], ["a floating chat", "ai-chat", "dialog"], ["a panel beside the ticket", "side-panels", undefined], ["a task's sheet", "task-sheet", "dialog"], ["a menu", "ticket-menu", "menu"]] as const) {
  test(`the keyboard in ${name}: it stays there, on an empty field and on a button`, async () => {
    for (const at of [".other", ".press"]) {
      setSystemTime(later);
      await draw(false, windowWith(className, role));
      await enter(at);
      setSystemTime(later + 60_000);
      await draw(true, windowWith(className, role));
      await press("2");
      expect(sent).toEqual([]);
      expect(document.activeElement === el(at)).toBe(true);
    }
  });
}

test("a window over the ticket that lost the keyboard to the page keeps the form behind it quiet", async () => {
  await draw(false, windowWith("overlay"));
  await draw(true, windowWith("overlay"));
  expect(document.activeElement === document.body).toBe(true);
});

test("an empty message box left alone doesn't count: 2 answers", async () => {
  setSystemTime(later);
  await draw(false);
  await enter(".box");
  setSystemTime(later + 5_001);
  await draw(true);
  await press("2");
  expect(sent).toEqual(["My answers:\n- Which logo? → Keep both"]);
});

test("a field entered or typed in a moment ago keeps the keyboard, also while it is empty", async () => {
  setSystemTime(later);
  await draw(false);
  await enter(".box");
  setSystemTime(later + 4_000);
  await press("Backspace");
  setSystemTime(later + 8_000);
  await draw(true);
  expect(document.activeElement === el(".box")).toBe(true);
});

test("Enter that sent the message ends the typing: the form that comes right after takes 2", async () => {
  setSystemTime(later);
  await draw(false);
  await enter(".box");
  await press("a");
  await press("Enter");
  (el(".box") as HTMLTextAreaElement).value = "";
  await draw(true);
  await press("2");
  expect(sent).toHaveLength(1);
});

test("coming back to the page puts the cursor back in the empty box: that is no typing", async () => {
  setSystemTime(later);
  await draw(false);
  await enter(".box");
  setSystemTime(later + 60_000);
  await act(async () => {
    window.dispatchEvent(new Event("blur"));
    el(".box").dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
  });
  await draw(true);
  expect(document.activeElement === el(".qcard")).toBe(true);
});

test("a form in a task's own sheet takes the keyboard there", async () => {
  await act(async () => root.render(createElement("section", { role: "dialog", className: "task-sheet", tabIndex: -1 })));
  await act(async () => el(".task-sheet").focus());
  await act(async () => root.render(createElement("section", { role: "dialog", className: "task-sheet", tabIndex: -1 },
    createElement(QuestionsForm, { questions, answered: false, disabled: false, onSubmit() {} }))));
  expect(document.activeElement === el(".qcard")).toBe(true);
});

test("moving to the next question takes the keyboard to the form, also with words in its own answer", async () => {
  await draw(true, null, { questions: [questions[0], { ...questions[0], question: "Which bag?" }] });
  await act(async () => {
    const own = el(".qother") as HTMLTextAreaElement;
    own.focus();
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(own, "both");
    own.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await press("Enter");
  expect(el(".qquestion").textContent).toBe("Which bag?");
  expect(document.activeElement === el(".qcard")).toBe(true);
});

const review = (id: string) => ({ id, teammate: "claude", title: id, body: "b", status: "review", tags: [], createdAt: at, updatedAt: at, sessionId: "s1", outcome: "done", desk: { who: "claude", state: "need" } }) as unknown as Ticket;

test("a held Cmd+Shift+Enter marks one ticket done; a second press marks the next", async () => {
  const tickets = [review("one"), review("two"), review("three")];
  let open = 0;
  const show = () => root.render(createElement(TicketDrawer, { key: tickets[open].id, profile: { slug: "sample", provider: "claude" } as Profile, ticket: tickets[open], tickets,
    onOpenTicket() {}, onClose() {}, onMove: (status: string) => updates.push({ id: tickets[open].id, status }), nav: { afterDone: () => tickets[open + 1]?.id, go: () => { open++; show(); } } } as never));
  const wait = () => act(async () => { await new Promise((r) => setTimeout(r, 30)); });
  const hit = async (repeat: boolean) => {
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", metaKey: true, shiftKey: true, repeat, bubbles: true, cancelable: true })); });
    await wait();
  };
  await act(async () => show());
  await wait();
  await hit(false);
  await hit(true);
  await hit(true);
  expect(updates).toEqual([{ id: "one", status: "done" }]);
  await hit(false);
  expect(updates.map((u) => u.id)).toEqual(["one", "two"]);
});

test("Mark done that asks about unfinished tasks keeps what the page showed at the press, though a run starts under the question", async () => {
  const moves: unknown[][] = [];
  const main = { ...review("main"), main: true, familyCard: { open: 1, tools: 2, running: [] } } as unknown as Ticket;
  const show = (ticket: Ticket) => act(async () => root.render(createElement(TicketDrawer, { profile: { slug: "sample", provider: "claude" } as Profile, ticket, tickets: [ticket],
    onOpenTicket() {}, onClose() {}, onMove: (...a: unknown[]) => moves.push(a) } as never)));
  await show(main);
  await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", metaKey: true, shiftKey: true, bubbles: true, cancelable: true })); });
  const confirm = () => [...document.querySelectorAll<HTMLButtonElement>(".overlay button")].find((b) => b.textContent!.startsWith("Move to Done"));
  expect(confirm()).toBeTruthy();
  await show({ ...main, running: true } as Ticket);
  await act(async () => confirm()!.click());
  expect(moves).toEqual([["done", { sawStatus: "review" }]]);
});
