// The forms and cards of a teammate's chat: the ticket's own, pressed through the chat, once.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { settled, until } from "../../lib/pageWait";

GlobalRegistrator.register({ url: "http://localhost:4000/#/~chat" });
afterAll(() => GlobalRegistrator.unregister());
Object.assign(globalThis, { EventSource: class { addEventListener() {} close() {} } });
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
const { createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { ChatEntries, Queued } = await import("./ChatEntries");
const { chatRows } = await import("./chatRows");
const { ChatTeammate } = await import("../chat/ConvTurn");
const { ChatName } = await import("../ticket/DeskName");
const { Toaster } = await import("../../components/toast");

const at = new Date().toISOString();
const FORM = [
  { question: "Which boxes?", options: [{ label: "Small", recommended: true }, { label: "Large" }], multiSelect: false },
  { question: "When?", options: [{ label: "1 March", recommended: true }, { label: "15 March" }], multiSelect: false },
];
const ask = { id: "q_1", rev: 1, sending: false };
const form = (more: object = {}) => ({ uuid: "1.f", title: "Gift boxes", questions: FORM, ask, ...more });
const idea = (more: object = {}) => ({ uuid: "1.11111111-1111-4111-8111-111111111111", proposal: { board: "shop", boardName: "Flower shop", title: "Pickup times", description: "Slots of 15 minutes" }, ...more });
const entry = (cards: object[], more: object = {}) => [{ uuid: "u1", at, kind: "user", text: "Plan it" }, { uuid: "pip-1-reply", at, kind: "reply", text: "Here it is.", tickets: [], saved: null, cards, ...more }];

let calls: { call: string; body: any }[], fail: Record<string, number>, opened: object[];
let root: ReturnType<typeof createRoot>;
const original = globalThis.fetch;
beforeEach(() => {
  localStorage.clear();
  calls = []; fail = {}; opened = [];
  globalThis.fetch = (async (path: string, init: RequestInit = {}) => {
    const { pathname } = new URL(path, location.href), call = `${init.method ?? "GET"} ${pathname}`;
    if (init.method && init.method !== "GET") calls.push({ call: call.replace("/api/chat-page/", ""), body: JSON.parse(String(init.body ?? "{}")) });
    const end = Object.keys(fail).find((k) => pathname.endsWith(k) && fail[k]! > 0);
    if (end) { fail[end]!--; return Response.json({ error: "This card was answered already." }, { status: 409 }); }
    if (pathname.endsWith("/claim")) return Response.json({ taken: 7 });
    if (pathname === "/api/profiles/shop/tickets") return Response.json({ id: "t_new", title: "Pickup times" });
    return Response.json({});
  }) as unknown as typeof fetch;
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => {
  document.querySelectorAll<HTMLElement>(".toast [aria-label=Dismiss]").forEach((b) => b.click());
  root.unmount(); document.body.innerHTML = ""; globalThis.fetch = original;
});

async function show(entries: object[]) {
  root.render(createElement(ChatTeammate.Provider, { value: { handle: "pip", name: "Pip" } }, createElement(ChatName.Provider, { value: "Pip" }, createElement(ChatEntries, {
    rows: chatRows(entries as any), home: "shop", tickets: {}, current: null, who: { bot: "pip", label: "Pip" }, onOpenTicket: (t: object) => opened.push(t), onAsks() {}, onChange() {}, onPressed() {},
  }), createElement(Toaster))));
  await settled();
}
const page = () => document.body.textContent!;
const button = (words: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent!.trim().startsWith(words));
const click = async (words: string) => { const b = button(words); if (!b) throw new Error(`no button ${words}`); b.click(); await settled(); };

test("a form stands under the reply with the teammate's name; its picks stay over a redraw and go in once", async () => {
  await show(entry([form()]));
  expect(page()).toContain("Pip has 2 questions");
  document.querySelectorAll<HTMLElement>(".qopt")[1]!.click();
  await until(() => page().includes("When?"));
  root.unmount();
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await show(entry([form()]));
  expect(page()).toContain("When?");
  document.querySelectorAll<HTMLElement>(".qopt")[0]!.click();
  // The press right after a jump to the check isn't taken as Send.
  const send = await until(() => button("Send"));
  await new Promise((r) => setTimeout(r, 700));
  send!.click(); send!.click();
  await until(() => calls.length);
  await settled();
  expect(calls).toMatchObject([{ call: "POST questions/q_1/answer", body: { typed: false, rev: 1, requestId: expect.any(String) } }]);
  expect(calls[0]!.body.text).toContain("Which boxes? → Large");
});

test("an answered, a skipped and a replaced form say so and can't be sent", async () => {
  await show(entry([form({ ask: undefined, done: { state: "answered", at, text: "My answers:\n- Which boxes? → Large\n- When? → 1 March" } })]));
  expect(page()).toContain("Answered 2 questions");
  await show(entry([form({ uuid: "1.g", ask: undefined, done: { state: "replied", at } })]));
  expect(page()).toContain("Replied in chat instead");
  expect(button("Send")).toBeUndefined();
});

test("Create and start takes the card, makes the ticket on its board and marks the card; a card somebody answered makes nothing", async () => {
  await show(entry([idea()]));
  expect(page()).toContain("Board: Flower shop");
  const b = button("Create and start")!;
  b.click(); b.click();
  await until(() => calls.length >= 3);
  await settled();
  const made = calls.filter((c) => c.call === "POST /api/profiles/shop/tickets");
  expect(made).toHaveLength(1);
  expect(made[0]!.body).toMatchObject({ title: "Pickup times", status: "ready", requestId: "11111111-1111-4111-8111-111111111111" });
  expect(calls.at(-1)).toMatchObject({ call: `POST chats/pip/cards/${idea().uuid}/done`, body: { state: "created", board: "shop", ticketId: "t_new", taken: 7 } });

  calls = []; fail = { "/claim": 1 };
  await show(entry([idea({ uuid: "1.22222222-2222-4222-8222-222222222222" })]));
  await click("Put in Backlog");
  await until(() => page().includes("This card was answered already."));
  expect(calls.map((c) => c.call.split("/").at(-1))).toEqual(["claim"]);

  await show(entry([idea({ done: { state: "created", at, board: "shop", ticketId: "t_new", title: "Pickup times" } })]));
  expect(button("Create and start")).toBeUndefined();
  await click("Open ticket");
  expect(opened).toEqual([{ board: "shop", id: "t_new" }]);
});

test("a press that gets no answer leaves the card taken; one the board turned down gives it back", async () => {
  const real = globalThis.fetch;
  const answer = { now: (): Response => { throw new TypeError("Failed to fetch"); } };
  globalThis.fetch = (async (path: string, init?: RequestInit) => (String(path).endsWith("/profiles/shop/tickets") ? answer.now() : real(path, init))) as unknown as typeof fetch;
  await show(entry([idea({ uuid: "1.33333333-3333-4333-8333-333333333333" })]));
  await click("Put in Backlog");
  await until(() => page().includes("Put in Backlog") && !button("Put in Backlog")!.disabled);
  expect(calls.map((c) => c.call.split("/").at(-1))).toEqual(["claim"]);
  calls = []; answer.now = () => Response.json({ error: "No such board" }, { status: 404 });
  await click("Put in Backlog");
  await until(() => calls.length >= 2);
  expect(calls.map((c) => c.call.split("/").at(-1))).toEqual(["claim", "release"]);
});

test("the copy card names the ticket and its board, and copies that one", async () => {
  await show(entry([{ uuid: "1.b", branch: { board: "shop", boardName: "Flower shop", ticketId: "t_cake", title: "Cake page", reason: "Two photos in a row" } }]));
  expect(page()).toContain("Cake page");
  expect(page()).toContain("Board: Flower shop");
  await click("Copy ticket");
  await until(() => calls.length >= 2);
  expect(calls.map((c) => c.call)).toContain("POST /api/profiles/shop/tickets/t_cake/branch");
  await show(entry([{ ...idea({ uuid: "1.d" }), proposal: { ...idea().proposal, teammate: "b_1", teammateName: "@mira" } }]));
  expect(page()).toContain("Board: Flower shop. @mira does it.");
});

test("what it did stands over the words, with a count of all steps", async () => {
  await show(entry([], { steps: [{ id: "a", text: "Read: orders.csv" }, { id: "b", text: "Grep: pickup" }], stepsLeft: 3 }));
  const turns = [...document.querySelectorAll(".turn")].map((t) => t.textContent!);
  expect(turns.findIndex((t) => t.includes("Did 5 steps"))).toBeLessThan(turns.findIndex((t) => t.includes("Here it is.")));
  expect(document.querySelectorAll(".turn.start")).toHaveLength(1);
});

test("its short messages are folded with the steps, in order, and the answer stands once", async () => {
  const steps = [{ id: "a", text: "Read: orders.csv" }, { id: "b", text: "Grep: pickup" }];
  await show(entry([], { steps, said: [{ at: 0, text: "I look at the **orders**." }, { at: 1, text: 'Now the pickups.\n<ckanban-replies>["Yes"]</ckanban-replies>' }] }));
  const line = document.querySelector<HTMLDetailsElement>(".steps-line")!;
  expect([line.open, line.querySelector("summary")!.textContent]).toEqual([false, "Did 2 steps · 2 messages"]);
  expect([...line.children].slice(1).map((c) => c.textContent!.trim())).toEqual(["I look at the orders.", "Read: orders.csv", "Now the pickups.", "Grep: pickup"]);
  expect(page().split("Here it is.")).toHaveLength(2);
  // Only a card's tool came after it, which is no step.
  await show(entry([form()], { said: [{ at: 0, text: "One question." }] }));
  expect(document.querySelector(".steps-line summary")!.textContent).toBe("1 message");
  // Saved before messages were kept, or nothing but the answer.
  await show(entry([], { steps }));
  expect(document.querySelector(".steps-line summary")!.textContent).toBe("Did 2 steps");
  await show(entry([]));
  expect(document.querySelector(".steps-line")).toBeNull();
});

test("a message that waits can be written again or taken back; too late says so and keeps the words", async () => {
  const went: string[] = [];
  let late = true;
  root.render(createElement("div", null, createElement(Queued, { text: "Second", change: async (t: string) => { if (late) throw new Error("It is on its way already."); went.push(t); }, back: async () => { went.push("back"); } }), createElement(Toaster)));
  await settled();
  await click("Edit");
  const box = document.querySelector<HTMLTextAreaElement>("textarea")!;
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, "Second, better");
  box.dispatchEvent(new Event("input", { bubbles: true }));
  await settled();
  await click("Save");
  expect(page()).toContain("It is on its way already.");
  expect(document.querySelector<HTMLTextAreaElement>("textarea")!.value).toBe("Second, better");
  late = false;
  await click("Save");
  await click("Take back");
  expect(went).toEqual(["Second, better", "back"]);
});

test("old reminders have a full message with files and links but no actions", async () => {
  const text = "Check [the market](https://example.com)\n\n- Count the boxes\n- Read [Order.txt](/api/attachments/" + "a".repeat(32) + ".txt)";
  await show([{ uuid: "old", kind: "reminder", at, text }]);
  const row = document.querySelector('[data-entry="old"]')!;
  expect(row.querySelector(".turn-name")?.textContent).toContain("PipReminder");
  expect(row.querySelectorAll(".reply-text li")).toHaveLength(2);
  expect(row.querySelector(".file-card")?.textContent).toContain("Order.txt");
  expect(row.querySelector("a[href^='https://example.com']")).toBeTruthy();
  expect(row.querySelector(".reminder-actions")).toBeNull();
});

test("reminder taps use the saved revision, keep buttons on failure and remove Undo after delivery", async () => {
  let state: any = { state: "open", rev: 0 };
  let failOnce = true;
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    if (init.method === "POST") {
      calls.push({ call: url, body: JSON.parse(String(init.body)) });
      if (failOnce) { failOnce = false; return Response.json({ error: "Could not save" }, { status: 500 }); }
      state = { state: url.endsWith("/done") ? "done" : url.endsWith("/undo") ? "open" : "waiting", rev: state.rev + 1, until: calls.at(-1)!.body.until, job: "one" };
    }
    return Response.json(state);
  }) as unknown as typeof fetch;
  const draw = () => show([{ uuid: "one", kind: "reminder", at, text: "Order boxes", reminder: state }]);
  await draw();
  await click("Done");
  await until(() => page().includes("Could not save"));
  const done = button("Done")!;
  done.click(); done.click();
  await until(() => button("Undo"));
  expect(calls).toHaveLength(2);
  await click("Undo");
  await click("Remind me later");
  expect(document.activeElement?.textContent).toBe("In an hour");
  const choices = document.querySelectorAll('[role="menuitem"]');
  expect(choices).toHaveLength(3);
  choices[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
  expect(document.activeElement).toBe(choices[1]!);
  await click("In a week");
  await until(() => page().includes("Reminds you again in a week"));
  expect(calls.at(-1)?.body.rev).toBe(2);
  state = { state: "returned", rev: 3 };
  await draw();
  expect(button("Undo")).toBeUndefined();
  expect(button("Remind me later")).toBeUndefined();
});

test("a failed reminder press reports only the tap, with actions below the face and message", async () => {
  let refreshed = false;
  globalThis.fetch = (async (_url: string, init: RequestInit = {}) => {
    if (!_url.includes("/reminders/")) return Response.json({});
    if (init.method !== "POST") refreshed = true;
    return Response.json({ error: init.method !== "POST" ? "Background read failed" : "Tap failed" }, { status: 500 });
  }) as unknown as typeof fetch;
  await show([{ uuid: "one", kind: "reminder", at, text: "Order boxes", reminder: { state: "open", rev: 0 } }]);
  await click("Done");
  await until(() => refreshed && page().includes("Tap failed"));
  await settled();
  expect(page()).not.toContain("Background read failed");
  expect(button("Done")?.disabled).toBe(false);
  expect(document.querySelector(".turn > .turn-body + .reminder-actions")).toBeTruthy();
});
