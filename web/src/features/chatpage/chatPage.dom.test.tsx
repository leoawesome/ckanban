// The Chat page's left and middle: the teammates, one chat with its lines, what waits, search, rules, and "seen".
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { settled, until } from "../../lib/pageWait";

GlobalRegistrator.register({ url: "http://localhost:4000/#/~chat" });
afterAll(() => GlobalRegistrator.unregister());
let source: any;
Object.assign(globalThis, { EventSource: class { constructor() { source = this; } addEventListener() {} close() {} } });
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
const { createElement, useState } = await import("react");
const { createRoot } = await import("react-dom/client");
const { ChatPage } = await import("./ChatPage");
const { useChatPage } = await import("./useChatPage");
const { NO_PLACE } = await import("./place");
const { TicketLinkContext, ticketFinder } = await import("../../lib/ticketLinkContext");

const PIP = "a".repeat(32), MOSS = "b".repeat(32);
const at = new Date().toISOString();
const mate = (bot: string, label: string, more: object = {}) => ({ bot, handle: label.toLowerCase(), label, does: "", main: bot === PIP, running: false, last: null, fresh: 0, runsOn: { ai: "claude", aiName: "Claude", model: "opus", effort: "high", modelLabel: "Claude Opus 5.6" }, ...more });
const ticket = (id: string, state: string, more: object = {}) => ({ board: "shop", boardName: "Flower shop", id, title: id, state, status: "review", label: null, ask: null, who: PIP, at, by: PIP, ...more });
const said = (uuid: string, text: string, more: object = {}) => ({ uuid, at, kind: "user", text, ...more });
const reply = (uuid: string, text: string | null, more: object = {}) => ({ uuid, at, kind: "reply", text, tickets: [], saved: null, ...more });
const named = (ticketId: string) => ({ board: "shop", ticketId, title: ticketId });

let chats: any[], entries: any[], tickets: any[], all: any[], live: any, older: string | null;
let calls: { how: string; path: string; body: any }[];
let answers: Record<string, () => Response | Promise<Response>>;
const original = globalThis.fetch;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  localStorage.clear();
  window.happyDOM.setInnerWidth(1440);
  chats = [mate(PIP, "Pip")]; entries = []; tickets = []; all = []; calls = []; older = null; answers = {};
  live = { id: `home${PIP}`, title: "Pip", face: `teammate:${PIP}`, updatedAt: at, createdAt: at, started: true, running: false };
  globalThis.fetch = (async (path: string, init: RequestInit = {}) => {
    const url = new URL(path, location.href), how = init.method ?? "GET";
    calls.push({ how, path: url.pathname + url.search, body: init.body ? JSON.parse(String(init.body)) : null });
    const own = answers[`${how} ${url.pathname.split("/").slice(3).join("/")}`];
    if (own) return own();
    if (url.pathname === "/api/chat-page/tickets") return Response.json({ tickets: all });
    if (url.pathname === "/api/chat-page") return Response.json({ on: true, home: "shop", homeName: "Flower shop", chats, fresh: 0 });
    if (/\/seen$/.test(url.pathname)) return Response.json({ ok: true });
    if (/\/messages$/.test(url.pathname)) return Response.json(live);
    if (/^\/api\/chat-page\/chats\/\w+$/.test(url.pathname)) return Response.json({ bot: url.pathname.split("/").at(-1), home: "shop", chat: live, entries, older, tickets: Object.fromEntries(tickets.map((t) => [`${t.board}/${t.id}`, t])) });
    return new Promise(() => {});
  }) as unknown as typeof fetch;
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => { root.unmount(); document.body.innerHTML = ""; globalThis.fetch = original; });

/** The app's ticket links, around the page: they open the full ticket. */
const boardLinks = {
  ...ticketFinder(async (ids) => Object.fromEntries(ids.filter((i) => i === "t_20261220_menu").map((i) => [i, { board: "shop", boardName: "Flower shop", title: "Cake menu" }]))),
  board: "east", open: (id: string, board: string) => { opened.push(`full ${board}/${id}`); },
};
let place: any;
const opened: string[] = [];
async function open(o: { phone?: boolean; covered?: boolean } = {}) {
  opened.length = 0;
  if (o.phone) window.happyDOM.setInnerWidth(390);
  function Host() {
    const page = useChatPage();
    const [p, setPlace] = useState(NO_PLACE);
    place = p;
    return createElement(ChatPage, { page, phone: !!o.phone, covered: !!o.covered, place: p, onPlace: setPlace, onOpenTicket: (b: string, id: string) => opened.push(`${b}/${id}`), onOpenTeammate: (h: string) => opened.push(h) });
  }
  root.render(createElement(TicketLinkContext.Provider, { value: boardLinks }, createElement(Host)));
  await until(() => document.querySelector(".chatp textarea"), 5000);
  await settled();
}
const page = () => document.body.textContent!;
const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>("button, [role=menuitem]")].find((b) => (b.getAttribute("aria-label") ?? b.textContent)!.trim() === label)!;
const box = () => document.querySelector<HTMLTextAreaElement>(".chatp .chat-composer textarea")!;
const type = async (el: HTMLInputElement | HTMLTextAreaElement, text: string) => {
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!.call(el, text);
  el.dispatchEvent(new Event("input", { bubbles: true }));
  await settled();
};
const enter = async () => { box().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); await settled(); };
const event = async (e: object) => { source.onmessage({ data: JSON.stringify({ profile: "shop", id: `home${PIP}`, ...e }) }); await settled(); };
const sent = (end: string) => calls.filter((c) => c.path.endsWith(end) && c.how !== "GET").map((c) => c.body);

test("the teammates: who is main, the last line, and what needs the user", async () => {
  chats = [mate(PIP, "Pip", { last: { at, from: "teammate", text: 'On it.\nCKANBAN_RESULT: {"status":"done"}' }, fresh: 2 }), mate(MOSS, "Moss", { last: { at, from: "board", what: "ready", text: "Rose boxes" } })];
  all = [ticket("Hours", "asks"), ticket("Menu", "working")];
  await open();
  const rows = () => [...document.querySelectorAll<HTMLElement>(".chatp-mate")];
  await until(() => rows()[0]?.textContent!.includes("1 needs you"));
  expect(rows()[0].textContent).toMatch(/Pip.*your main teammate.*Opus 5.6.*On it\.(?!.*CKANBAN).*1 needs you.*2/);
  expect(rows()[1].textContent).toContain("Ready to check: Rose boxes");
  rows()[1].click();
  await until(() => document.querySelector(".chatp-chat")!.getAttribute("aria-label") === "Chat with Moss");
  expect(place.bot).toBe(MOSS);
});

test("the model stands in the list and in the header; a quiet teammate says what it does, and nobody is taken off", async () => {
  const codex = { ai: "codex", aiName: "Codex", model: null, effort: null, modelLabel: "Codex GPT-6.1 Sol" };
  chats.push(mate(MOSS, "Moss", { does: "Sorts customer mail", runsOn: codex }), mate("c".repeat(32), "Rosa"));
  await open();
  const rows = [...document.querySelectorAll<HTMLElement>(".chatp-mate")];
  expect(rows[1].textContent).toMatch(/Moss.*Codex default.*Sorts customer mail/);
  expect(rows[2].textContent).toContain("No messages yet");
  expect(document.querySelector(".chatp-who small")!.textContent).toBe("Opus 5.6 · your main teammate, on all boards");
  rows[1].click();
  (await until(() => button("More for Moss"))).click(); await settled();
  expect(document.querySelector(".chatp-who small")!.textContent).toBe("Codex default · Sorts customer mail");
  expect([...document.querySelectorAll("[role=menuitem]")].map((e) => e.textContent)).toEqual(["What Moss keeps in mind", "Open Moss in Team", "Make main"]);
});

test("Make main puts that teammate on top, keeps its chat open, and isn't there on the main one", async () => {
  chats.push(mate(MOSS, "Moss"));
  answers["PATCH "] = () => { chats = [mate(MOSS, "Moss", { main: true }), mate(PIP, "Pip", { main: false })]; return Response.json({ on: true, home: "shop", homeName: "", chats, fresh: 0 }); };
  await open();
  button("More for Pip").click(); await settled();
  expect(button("Make main")).toBeUndefined();
  document.querySelectorAll<HTMLElement>(".chatp-mate")[1].click();
  (await until(() => button("More for Moss"))).click();
  (await until(() => button("Make main"))).click();
  await until(() => document.querySelector(".chatp-mate b")!.textContent === "Moss");
  expect(sent("/api/chat-page")).toEqual([{ main: MOSS }]);
  expect(document.querySelector(".chatp-chat")!.getAttribute("aria-label")).toBe("Chat with Moss");
  expect(document.querySelector(".chatp-who small")!.textContent).toContain("your main teammate");
});

test("another main teammate, picked in another window, doesn't take the open chat away", async () => {
  chats.push(mate(MOSS, "Moss"));
  await open();
  chats = [mate(MOSS, "Moss", { main: true }), mate(PIP, "Pip", { main: false })];
  await event({ type: "chatpage.updated", bot: null });
  await until(() => document.querySelector(".chatp-mate b")!.textContent === "Moss");
  expect(document.querySelector(".chatp-chat")!.getAttribute("aria-label")).toBe("Chat with Pip");
});

test("a board from before the models: names alone", async () => {
  chats = [mate(PIP, "Pip", { runsOn: undefined })];
  await open();
  expect(document.querySelector(".chatp-model")).toBeNull();
  expect(document.querySelector(".chatp-who small")!.textContent).toBe("your main teammate, on all boards");
});

test("the order holds still under the pointer and follows once it is gone", async () => {
  const ROSA = "c".repeat(32);
  chats.push(mate(MOSS, "Moss"), mate(ROSA, "Rosa"));
  await open();
  const names = () => [...document.querySelectorAll(".chatp-mate b")].map((b) => b.textContent).join(" ");
  const box = document.querySelector(".chatp-mates-list")!;
  const move = (type: string, from: Element, to: Element) => { from.dispatchEvent(new PointerEvent(type, { bubbles: true, relatedTarget: to } as any)); };
  move("pointerover", box, document.body);
  await settled();
  chats = [chats[0], mate(ROSA, "Rosa", { fresh: 1 }), chats[1]];
  await event({ type: "chatpage.updated", bot: ROSA });
  await until(() => document.querySelector(".chatp-mate .chatp-fresh"));
  expect(names()).toBe("Pip Moss Rosa");
  move("pointerout", box, document.body);
  await until(() => names() === "Pip Rosa Moss");
});

test("+ opens the new teammate window at once", async () => {
  await open();
  button("New teammate").click();
  await until(() => document.querySelector(".modal"));
  expect(button("Add teammate")).toBeDefined();
});

test("on a phone the button names who is open and counts the others' news; the sheet switches the chat", async () => {
  chats = [mate(PIP, "Pip", { fresh: 5 }), mate(MOSS, "Moss", { fresh: 2 })];
  await open({ phone: true });
  const top = document.querySelector<HTMLElement>(".chatp-open")!;
  expect(top.getAttribute("aria-label")).toBe("Teammates. Open: Pip, Opus 5.6. 2 new from others");
  expect(document.querySelector(".chatp-mate")).toBeNull();
  top.click();
  (await until(() => document.querySelectorAll<HTMLElement>(".modal .chatp-mate")[1])).click();
  await until(() => place.bot === MOSS);
  expect(document.querySelector(".modal")).toBeNull();
  document.querySelector<HTMLElement>(".chatp-open")!.click();
  (await until(() => button("New teammate"))).click();
  await until(() => button("Add teammate"));
  expect(document.querySelectorAll(".modal")).toHaveLength(1);
});

test("a ticket shows its state now, once with a button: Answer opens it beside the chat", async () => {
  entries = [reply("r1", "Started.", { tickets: [named("Hours"), named("Old")], saved: "Ask before going live" }),
    { uuid: "n1", at, kind: "news", what: "asks", ...named("Hours"), text: "" }];
  tickets = [ticket("Hours", "asks", { ask: "Open on Sunday?" }), ticket("Old", "gone", { title: null })];
  await open();
  await until(() => document.querySelectorAll(".chat-log .tk").length === 3);
  // The state once on each row, and the time only on the board's own line.
  expect([...document.querySelectorAll(".chat-log .tk-state")].map((e) => e.textContent)).toEqual(["Needs you", "Deleted", "Needs you"]);
  expect(document.querySelectorAll(".chat-log .tk-time")).toHaveLength(1);
  expect(page().match(/Open on Sunday\?/g)).toHaveLength(1);
  expect(document.querySelectorAll(".chat-log .tk .btn")).toHaveLength(1);
  const gone = document.querySelector(".tk.gone")!;
  expect(gone.textContent).toContain("Deleted");
  expect(gone.querySelector("button")).toBeNull();
  expect(document.querySelector(".chatp-saved")!.textContent).toBe("SavedChange");
  button("Answer: Hours").click();
  await until(() => place.ticket);
  expect(place.ticket).toEqual({ board: "shop", id: "Hours" });
  expect(opened).toEqual([]);
});

test("an older line of the board tells what happened, the newest one how the ticket is now; only answers have a face", async () => {
  entries = [reply("r1", "Started."), { uuid: "n1", at, kind: "news", what: "asks", ...named("Hours"), text: "" }, said("u1", "Until 14:00"),
    { uuid: "n2", at, kind: "news", what: "ready", ...named("Hours"), text: "" }, reply("r2", "Have a look.")];
  tickets = [ticket("Hours", "working")];
  await open();
  await until(() => document.querySelectorAll(".chat-log .tk").length === 2);
  expect([...document.querySelectorAll(".chat-log .tk-state")].map((e) => e.textContent)).toEqual(["Asked you", "Working"]);
  expect([...document.querySelectorAll(".chat-log .turn")].map((e) => !!e.querySelector(".turn-av"))).toEqual([true, false, false, true]);
});

test("on a phone the ticket opens over the page", async () => {
  entries = [reply("r1", "Started.", { tickets: [named("Hours")] })];
  tickets = [ticket("Hours", "asks")];
  await open({ phone: true });
  (await until(() => button("Answer: Hours"))).click();
  await settled();
  expect([opened, place.ticket]).toEqual([["shop/Hours"], null]);
});

for (const phone of [false, true]) test(`a ticket named in a reply opens ${phone ? "over the chat on a phone" : "beside the chat"}, and Copy has no id`, async () => {
  entries = [reply("r1", "**Cake menu** (t_20261220_menu) is ready.")];
  await open({ phone });
  const link = await until(() => document.querySelector<HTMLElement>(".chat-log a.tk-link"));
  expect(document.querySelector(".chat-log .reply-text")!.textContent!.trim()).toBe("Cake menu is ready.");
  let copied = "";
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (t: string) => { copied = t; } } });
  document.querySelector<HTMLElement>(".chat-log .reply-actions button")!.click();
  await until(() => copied);
  expect(copied).toBe("**Cake menu** is ready.");
  link.click();
  await settled();
  expect([opened, place.ticket]).toEqual(phone ? [["shop/t_20261220_menu"], null] : [[], { board: "shop", id: "t_20261220_menu" }]);
});

test("a message sent while it answers waits under the reply, also once the server has it", async () => {
  entries = [said("u1", "First")];
  live.running = true;
  await open();
  await event({ type: "chat.draft", text: "Working on" });
  await type(box(), "Second");
  answers[`POST chats/${PIP}/messages`] = () => { entries = [...entries, said("u2", "Second", { queued: true })]; return Response.json({ ...live, queued: true }, { status: 202 }); };
  await enter();
  await until(() => page().includes("Waiting · goes after this reply"));
  await event({ type: "chat.updated", chat: live });
  await until(() => document.querySelector("[data-entry=u2]"));
  expect(document.querySelectorAll(".conv-msg.user.pending")).toHaveLength(1);
  const log = document.querySelector(".chat-log")!.textContent!;
  expect(log.indexOf("Second")).toBeGreaterThan(log.indexOf("Working on"));
  expect(sent("/messages")).toEqual([{ text: "Second", typed: true }]);
  expect(box().value).toBe("");
});

test("a refused message comes back to the box with a reason", async () => {
  await open();
  await type(box(), "Hello");
  answers[`POST chats/${PIP}/messages`] = () => Response.json({ error: "Pip can't answer now." }, { status: 400 });
  await enter();
  await until(() => page().includes("Pip can't answer now."));
  expect(box().value).toBe("Hello");
});

test("a reply that was cut off sends its question again; suggested answers send themselves", async () => {
  entries = [said("u1", "Go"), reply("r1", null, { incomplete: true, retry: "tok" })];
  await open();
  (await until(() => button("Retry"))).click();
  await until(() => sent("/messages").length);
  expect(sent("/messages")).toEqual([{ retry: "tok" }]);
  entries = [said("u1", "Go"), reply("r2", 'Shall I?\n<ckanban-replies>["Yes, go ahead"]</ckanban-replies>')];
  await event({ type: "chat.updated", chat: live });
  (await until(() => document.querySelector<HTMLElement>(".quick-reply"))).click();
  await until(() => sent("/messages").length === 2);
  expect(sent("/messages")[1]).toEqual({ text: "Yes, go ahead", typed: false });
  expect(page()).not.toContain("ckanban-replies");
});

test("a tapped answer that failed is still a tapped one at Retry", async () => {
  entries = [said("u1", "Go"), reply("r2", 'Shall I?\n<ckanban-replies>["Yes, go ahead"]</ckanban-replies>')];
  answers[`POST chats/${PIP}/messages`] = () => { throw new Error("offline"); };
  await open();
  (await until(() => document.querySelector<HTMLElement>(".quick-reply"))).click();
  const again = await until(() => button("Retry failed message"));
  delete answers[`POST chats/${PIP}/messages`];
  again.click();
  await until(() => sent("/messages").length === 2);
  expect(sent("/messages")).toEqual(Array(2).fill({ text: "Yes, go ahead", typed: false }));
});

test("a kept line that was taken out or replaced says so in words", async () => {
  entries = [reply("r1", "OK.", { saved: "No longer kept: Ask before going live" }), reply("r2", "OK.", { saved: "Cakes go to Mia (instead of: Cakes go to Rex)" })];
  await open();
  await until(() => document.querySelectorAll(".chatp-saved").length === 2);
  expect([...document.querySelectorAll(".chatp-saved")].map((e) => e.textContent)).toEqual(["No longer kept: Ask before going liveChange", "Cakes go to Mia (instead of: Cakes go to Rex)Change"]);
});

test("several kept lines changed by one reply stand under each other", async () => {
  entries = [reply("r1", "OK.", { saved: "Short answers\nNo longer kept: Ask before going live" })];
  await open();
  await until(() => !!document.querySelector(".chatp-saved"));
  expect([...document.querySelectorAll(".chatp-saved > div > div")].map((e) => e.textContent)).toEqual(["Short answers", "No longer kept: Ask before going live"]);
});

test("the chat in front counts as seen; with a ticket over the page or the window hidden it doesn't", async () => {
  chats = [mate(PIP, "Pip", { fresh: 3 })];
  entries = [reply("r1", "News for you.")];
  await open({ covered: true });
  await until(() => page().includes("News for you."));
  expect(sent("/seen")).toEqual([]);
  root.unmount(); document.body.innerHTML = "";
  root = createRoot(document.body.appendChild(document.createElement("div")));
  Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
  try {
    await open();
    await until(() => page().includes("News for you."));
    expect(sent("/seen")).toEqual([]);
  } finally {
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
  }
  document.dispatchEvent(new Event("visibilitychange"));
  await until(() => sent("/seen").length === 1);
});

test("a draft stays with its own chat", async () => {
  chats.push(mate(MOSS, "Moss"));
  await open();
  await type(box(), "For Pip");
  const go = async (i: number, label: string) => { [...document.querySelectorAll<HTMLElement>(".chatp-mate")][i].click(); await until(() => box()?.getAttribute("aria-label") === `Message to ${label}`); };
  await go(1, "Moss");
  expect(box().value).toBe("");
  await go(0, "Pip");
  expect(box().value).toBe("For Pip");
});

test("search goes further back by itself while a part has no hit, then on request, and a hit opens the chat there", async () => {
  await open();
  const hit = (uuid: string, text: string) => ({ uuid, at, kind: "user", text, before: `b-${uuid}` });
  const parts = [{ hits: [], more: true, next: "p1" }, { hits: [hit("h1", "Rose boxes")], more: true, next: "p2" }, { hits: [hit("h2", "Older rose")], more: false, next: null }];
  answers[`GET chats/${PIP}/search`] = () => Response.json(parts.shift());
  button("Search older messages").click();
  await type(await until(() => document.querySelector<HTMLInputElement>("input[type=search]")), "rose");
  (await until(() => button("Older results"))).click();
  await until(() => page().includes("Older rose"));
  expect(button("Older results")).toBeUndefined();
  expect(calls.filter((c) => c.path.includes("/search")).map((c) => c.path.split("?")[1])).toEqual(["q=rose", "q=rose&from=p1", "q=rose&from=p2"]);
  entries = [said("h2", "Older rose")];
  [...document.querySelectorAll<HTMLElement>(".qc-row")][1].click();
  await until(() => document.querySelector(".chatp-hit"));
  expect(calls.at(-1)!.path).toContain("before=b-h2");
  button("Back to the newest").click();
  await until(() => box());
});

test("Change opens what it keeps in mind; Save sends the revision it was read at, Undo takes the last change back", async () => {
  entries = [reply("r1", "OK.", { saved: "Ask first" })];
  answers[`GET chats/${PIP}/rules`] = () => Response.json({ revision: 4, text: "Ask first", undo: 3 });
  answers[`PUT chats/${PIP}/rules`] = () => Response.json({ revision: 5, text: "Ask always", undo: 4 });
  answers[`POST chats/${PIP}/rules/undo`] = () => Response.json({ revision: 5, text: "", undo: null });
  await open();
  (await until(() => button("Change"))).click();
  const field = await until(() => document.querySelector<HTMLTextAreaElement>(".modal textarea"));
  expect(field.value).toBe("Ask first");
  await type(field, "Ask always");
  button("Save").click();
  await until(() => sent("/rules").length);
  expect(sent("/rules")).toEqual([{ revision: 4, text: "Ask always" }]);
  await until(() => !document.querySelector(".modal"));
  button("Change").click();
  (await until(() => button("Undo last change"))).click();
  await until(() => sent("/undo").length);
  expect(sent("/undo")).toEqual([{ revision: 4, target: 3 }]);
});
