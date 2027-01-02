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
const { Toaster } = await import("../../components/toast");
const { NO_PLACE } = await import("./place");
const { noteAnswer } = await import("./answers");
const { RETRY } = await import("../chat/ChatParts");
const { HANDOFF_RUNNING_MS } = await import("../../lib/liveReply");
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
afterEach(() => {
  // Messages outlive the page: the next test would press an earlier one's Undo.
  document.querySelectorAll<HTMLElement>(".toast [aria-label=Dismiss]").forEach((b) => b.click());
  root.unmount(); document.body.innerHTML = ""; globalThis.fetch = original;
});

/** The app's ticket links, around the page: they open the full ticket. */
const boardLinks = {
  ...ticketFinder(async (ids) => Object.fromEntries(ids.filter((i) => i === "t_20261220_menu").map((i) => [i, { board: "shop", boardName: "Flower shop", title: "Cake menu" }]))),
  board: "east", open: (id: string, board: string) => { opened.push(`full ${board}/${id}`); },
};
let place: any;
/** Told to the app, which asks before another page takes this one's place. */
let dirty = false;
const opened: string[] = [];
async function open(o: { phone?: boolean; covered?: boolean } = {}) {
  opened.length = 0;
  if (o.phone) window.happyDOM.setInnerWidth(390);
  function Host({ phone }: { phone: boolean }) {
    const page = useChatPage();
    const [p, setPlace] = useState(NO_PLACE);
    const [web, setWeb] = useState(false);
    place = p;
    return createElement(ChatPage, { page, phone, web, onWeb: setWeb, onDirty: (d: boolean) => { dirty = d; }, covered: !!o.covered, place: p, onPlace: setPlace, onOpenTicket: (b: string, id: string, asked?: boolean) => opened.push(`${b}/${id}${asked ? " at its card" : ""}`), onOpenTeammate: (h: string) => opened.push(h) });
  }
  const render = (phone: boolean) => root.render(createElement(TicketLinkContext.Provider, { value: boardLinks }, createElement(Host, { phone }), createElement(Toaster)));
  render(!!o.phone);
  if (o.phone) (await until(() => document.querySelector<HTMLButtonElement>(".chatp-lead"))).click();
  await until(() => document.querySelector(".chatp textarea"), 5000);
  await settled();
  return render;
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
const sent = (end: string) => calls.filter((c) => c.path.endsWith(end) && c.how !== "GET").map(({ body }) => { if (end !== "/messages") return body; const { requestId: _, ...rest } = body; return rest; });
/** The ids of the messages sent, in order. */
const sentIds = () => calls.filter((c) => c.path.endsWith("/messages") && c.how !== "GET").map((c) => c.body.requestId);

test("turning sideways and back while the camera is open keeps the same draft target", async () => {
  const render = await open({ phone: true });
  const field = box();
  await type(field, "Keep this");
  for (const width of [844, 390]) {
    window.happyDOM.setInnerWidth(width);
    render(width === 390);
    await settled();
    expect(field.isConnected).toBe(true);
    expect(box().value).toBe("Keep this");
  }
});

test("the teammates: who is main, the last line, and what needs the user", async () => {
  chats = [mate(PIP, "Pip", { last: { at, from: "teammate", text: 'On it.\nCKANBAN_RESULT: {"status":"done"}' }, fresh: 2 }), mate(MOSS, "Moss", { last: { at, from: "board", what: "ready", text: "Rose boxes", board: "shop", ticketId: "Roses" } })];
  all = [ticket("Hours", "asks"), ticket("Menu", "working"), ticket("Roses", "check")];
  await open();
  const rows = () => [...document.querySelectorAll<HTMLElement>(".chatp-mate")];
  await until(() => rows()[0]?.textContent!.includes("Needs you"));
  expect(rows()[0].textContent).toMatch(/^Pip, Main teammate, on Opus 5\.6.*, 2 new, \d\d:\d\d, Needs you · Hours2$/);
  // Heard although the line says Needs you.
  expect(rows()[0].textContent).toContain(", working on 1 ticket");
  expect(rows()[1].textContent).toContain("Ready to check · Rose boxes");
  rows()[1].click();
  await until(() => document.querySelector(".chatp-chat")!.getAttribute("aria-label") === "Chat with Moss");
  expect(place.bot).toBe(MOSS);
});

test("a teammate's line about a ticket that needed the user says how that ticket is now", async () => {
  const last = (what: string, ticketId: string) => ({ last: { at, from: "board", what, text: ticketId, board: "shop", ticketId } });
  chats = [mate(PIP, "Pip", last("stuck", "Hours"))];
  let busy = true;
  const tile = async (state: string | null, more: object = {}) => {
    all = [ticket("Other", busy ? "working" : "done"), ...(state ? [ticket("Hours", state, more)] : [])];
    await open();
    await until(() => document.querySelector(".chatp-group"));
    const text = document.querySelector(".chatp-lead small")!.textContent;
    root.unmount(); document.body.innerHTML = "";
    root = createRoot(document.body.appendChild(document.createElement("div")));
    return text;
  };
  // One status only: what runs or needs the user goes before how this ticket is.
  expect(await tile("working")).toBe("2 working · Hours");
  expect(await tile("check")).toBe("Working · Hours");
  expect(await tile("asks")).toBe("Needs you · Hours");
  expect(await tile("stuck")).toBe("Needs you · Hours");
  // Nothing else runs: the ticket's own status, in the same form.
  busy = false;
  expect(await tile("check")).toBe("Ready to check · Hours");
  expect(await tile("done")).toBe("Done · Hours");
  expect(await tile("snoozed")).toBe("Snoozed · Hours");
  expect(await tile("waiting", { rests: { until: null, auto: true } })).toBe("Paused · Hours");
  // Another teammate works on it, or its question stands in another's chat: the word is in that one's row.
  expect(await tile("working", { who: MOSS })).toBe("Hours");
  chats.push(mate(MOSS, "Moss"));
  expect(await tile("asks", { asksIn: MOSS })).toBe("Hours");
  // Not in the list any more: it doesn't need the user, whatever the board said then. Done stays true.
  expect(await tile(null)).toBe("Hours");
  chats = [mate(PIP, "Pip", last("done", "Hours"))];
  expect(await tile(null)).toBe("Done · Hours");
  expect(await tile("working")).toBe("Working · Hours");
});

test("the second line starts with what waits or runs: needing the user wins, and a teammate that writes still says so", async () => {
  const last = { at, from: "teammate", text: "Two loaves left." };
  chats = [mate(PIP, "Pip"), mate(MOSS, "Moss", { last })];
  const line = async (states: string[], running = false) => {
    chats[1] = { ...chats[1], running };
    all = [...states.map((s, i) => ticket(`T${i}`, s, { by: MOSS, who: MOSS })), ticket("Other", "done")];
    await open();
    await until(() => document.querySelector(".chatp-row, .chatp-group"));
    const small = others()[0].querySelector("small")!, text = [small.textContent, small.querySelector("i")?.className ?? null];
    root.unmount(); document.body.innerHTML = "";
    root = createRoot(document.body.appendChild(document.createElement("div")));
    return text;
  };
  expect(await line([])).toEqual(["Two loaves left.", null]);
  expect(await line(["working"])).toEqual(["Working · Two loaves left.", "working"]);
  expect(await line(["working", "working"])).toEqual(["2 working · Two loaves left.", "working"]);
  expect(await line(["asks", "working"])).toEqual(["Needs you · T0", "needs"]);
  expect(await line(["asks", "stuck"], true)).toEqual(["2 need you · Writing…", "needs"]);
  expect(await line(["working"], true)).toEqual(["Working · Writing…", "working"]);
  expect(await line([], true)).toEqual(["Writing…", null]);
});

test("a row that needs the user shows its newest question, on two lines", async () => {
  chats = [mate(PIP, "Pip", { last: { at, from: "teammate", text: "Handed it to Moss." } })];
  all = [ticket("Hours", "asks", { ask: "Until when are we open on 24 December?" })];
  await open();
  await until(() => lead().querySelector(".chatp-mate-line.asks"));
  expect(lead().querySelector(".asks > small")!.textContent).toBe("Needs you · Until when are we open on 24 December?");
  all = [ticket("Hours", "done")];
  await event({ type: "ticket.updated" });
  await until(() => !lead().querySelector(".chatp-mate-line.asks"));
  expect(lead().querySelector("small")!.textContent).toBe("Handed it to Moss.");
});

test("who works on a ticket has the dot and the word, not who handed it out; both go when its last ticket ends", async () => {
  const last = { at, from: "teammate", text: "Two loaves left." };
  chats = [mate(PIP, "Pip", { last }), mate(MOSS, "Moss", { last })];
  const rows = () => [lead(), others()[0]].map((r) => [!!r.querySelector(".chatp-mate-face > .chatp-works"), r.querySelector("small")!.textContent]);
  const now = async (tickets: any[], want: [boolean, string][]) => { all = tickets; await event({ type: "ticket.updated" }); await until(() => JSON.stringify(rows()) === JSON.stringify(want), 5000); };
  const moss = (id: string, state = "working", more: object = {}) => ticket(id, state, { who: MOSS, ...more });
  all = [moss("Hours")];
  await open();
  await until(() => rows()[1][0]);
  // Pip handed it out and says nothing.
  expect(rows()).toEqual([[false, "Two loaves left."], [true, "Working · Two loaves left."]]);
  expect(others()[0].title).toBe("Moss\nOpus 5.6\nTwo loaves left.\nWorking on 1 ticket:\nHours");
  await now([moss("Hours"), moss("Menu", "working", { board: "bakery" }), moss("Sign", "waiting"), moss("Cart", "snoozed"), moss("Oven", "waiting", { rests: { until: null, auto: true } })], [[false, "Two loaves left."], [true, "2 working · Two loaves left."]]);
  // Heard once: the word on the line is for the eyes only, and the row's description doesn't count them again.
  expect(others()[0].textContent!.match(/working on 2 tickets/g)).toHaveLength(1);
  expect(others()[0].querySelector("small > [aria-hidden]")!.textContent).toBe("2 working · ");
  expect(others()[0].getAttribute("aria-description")).toBe("Moss\nOpus 5.6\nTwo loaves left.\nHours\nMenu");
  // A question of its own ticket stands in front; the dot stays.
  await now([moss("Hours"), moss("Menu", "asks", { asksIn: MOSS })], [[false, "Two loaves left."], [true, "Needs you · Menu"]]);
  await now([moss("Hours", "done")], [[false, "Two loaves left."], [false, "Two loaves left."]]);
  expect(others()[0].title).toBe("Moss\nOpus 5.6\nTwo loaves left.");
  expect(others()[0].hasAttribute("aria-description")).toBe(false);
}, 20_000);

test("pointing at a teammate with many tickets names the first few and how many more", async () => {
  all = Array.from({ length: 8 }, (_, i) => ticket(`T${i}`, "working"));
  await open();
  await until(() => lead().querySelector(".chatp-works"));
  expect(lead().title).toEndWith("\nWorking on 8 tickets:\nT0\nT1\nT2\nT3\nT4\nand 3 more");
});

test("the model is heard in the list and stands in the header; a quiet teammate says what it does, and nobody is taken off", async () => {
  const codex = { ai: "codex", aiName: "Codex", model: null, effort: null, modelLabel: "Codex GPT-6.1 Sol" };
  chats.push(mate(MOSS, "Moss", { does: "Sorts customer mail", runsOn: codex }), mate("c".repeat(32), "Rosa"));
  await open();
  const rows = [...document.querySelectorAll<HTMLElement>(".chatp-mate")];
  expect(rows[1].textContent).toMatch(/Moss.*Codex default.*Sorts customer mail/);
  expect(rows[2].textContent).toContain("No messages yet");
  expect(document.querySelector(".chatp-who small")!.textContent).toBe("Opus 5.6 · your main teammate, on all boards");
  rows[1].click();
  await until(() => button("Moss's settings"));
  expect(document.querySelector(".chatp-who small")!.textContent).toBe("Codex default · Sorts customer mail");
  expect([...document.querySelectorAll(".chatp-who .icon-btn")].map((e) => e.getAttribute("aria-label"))).toEqual(["Search older messages", "Start fresh", "Moss's settings"]);
  button("Moss's settings").click();
  expect(opened).toEqual([MOSS]);
});

test("a home board is a heading in the list and stands in the header, on a phone after the model; its changes are read", async () => {
  chats = [mate(PIP, "Pip", { homeBoard: { slug: "shop", name: "Flower shop" } }), mate(MOSS, "Moss", { does: "Sorts customer mail", homeBoard: { slug: "bakery", name: "Bakery" }, last: { at, from: "teammate", text: "Two loaves left." } })];
  await open();
  const rows = () => [...document.querySelectorAll<HTMLElement>(".chatp-mate")];
  const headings = () => [...document.querySelectorAll(".chatp-others")].map((e) => e.textContent);
  // The main one has none, also with a home board; pointing at a row names it.
  expect([rows()[0].querySelector("small")!.textContent, headings()]).toEqual(["No messages yet", ["Bakery"]]);
  expect(rows().map((e) => e.title)).toEqual(["Pip, your main teammate\nOpus 5.6 · at home on Flower shop\nNo messages yet", "Moss\nOpus 5.6 · at home on Bakery\nTwo loaves left."]);
  expect(document.querySelector<HTMLElement>(".chatp-lead .chatp-main")!.title).toBe("Main teammate");
  expect(document.querySelector(".chatp-who small")!.textContent).toBe("Opus 5.6 · your main teammate, at home on Flower shop");
  rows()[1].click();
  await until(() => document.querySelector(".chatp-who small")!.textContent === "Opus 5.6 · at home on Bakery");
  chats = [chats[0], mate(MOSS, "Moss", { homeBoard: { slug: "bakery", name: "Bread shop" } })];
  await event({ type: "profile.updated", slug: "bakery" });
  await until(() => headings()[0] === "Bread shop");
  root.unmount(); document.body.innerHTML = "";
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await open({ phone: true });
  const top = document.querySelector<HTMLElement>(".chatp-back")!;
  expect(top.parentElement!.querySelector("small")!.textContent).toBe("Main · Flower shop · Opus 5.6");
  expect(top.getAttribute("aria-label")).toBe("Back to teammates");
});

test("a model nobody chose is named in the header, with a title that says it is the default", async () => {
  const runs = { ai: "claude", aiName: "Claude", model: "opus", effort: null, modelLabel: "Claude Opus 5.6", modelDefault: true };
  chats = [mate(PIP, "Pip", { runsOn: runs }), mate(MOSS, "Moss")];
  await open();
  expect(document.querySelector<HTMLElement>(".chatp-who small b")!.title).toBe("The default now");
});

/** A board that takes the change, and how it stands after it. */
const board = (list: any[]) => Response.json({ on: true, home: "shop", homeName: "", chats: list, fresh: 0 });
const takesMain = () => { answers["PATCH "] = () => { const { main } = calls.at(-1)!.body; chats = chats.map((c) => ({ ...c, main: c.bot === main })).sort((a, b) => +b.main - +a.main); return board(chats); }; };
const lead = () => document.querySelector<HTMLElement>(".chatp-lead")!;
const leads = () => lead().querySelector("b")!.textContent;
const others = () => [...document.querySelectorAll<HTMLElement>(".chatp-mate:not(.chatp-lead, .chatp-ghost)")];
const mouse = (type: string, el: EventTarget, x = 0, y = 0) => el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: x, clientY: y }));
/** Picks up Moss's row at 200,300 and moves it by 100,100. The tile stands at 0,0 and is 300 x 100. */
async function lift() {
  lead().getBoundingClientRect = () => new DOMRect(0, 0, 300, 100);
  mouse("mousedown", others()[0].querySelector("b")!, 200, 300);
  mouse("mousemove", document, 200, 303); await settled();
  expect(document.querySelector(".chatp-drop")).toBeNull();
  mouse("mousemove", document, 300, 400); await settled();
}

test("the main teammate stands first, the others under their home boards, without headings while nobody has one; the open chat is marked on either", async () => {
  await open();
  expect(leads()).toBe("Pip");
  expect(document.querySelector(".chatp-others")).toBeNull();
  expect(lead().querySelector("i")).toBeNull();
  chats = [...chats, mate(MOSS, "Moss")];
  await event({ type: "chatpage.updated", bot: null });
  await until(() => others().length === 1);
  expect(document.querySelector(".chatp-others")).toBeNull();
  chats = [...chats, mate("c".repeat(32), "Rosa", { homeBoard: { slug: "bakery", name: "Bakery" } })];
  await event({ type: "chatpage.updated", bot: null });
  await until(() => document.querySelector(".chatp-others"));
  expect([...document.querySelector(".chatp-mates-list")!.children].map((e) => e.querySelector("b")?.textContent ?? `# ${e.textContent}`)).toEqual(["Pip", "# Bakery", "Rosa", "# No home board", "Moss"]);
  chats = chats.slice(0, 2);
  await event({ type: "chatpage.updated", bot: null });
  await until(() => others().length === 1);
  expect(lead().getAttribute("aria-current")).toBe("true");
  others()[0].click();
  await until(() => others()[0].getAttribute("aria-current") === "true");
  expect(lead().getAttribute("aria-current")).toBeNull();
});

test("a teammate dragged onto the tile is main at once, also under the pointer; the open chat stays, and Undo brings the earlier one back", async () => {
  chats.push(mate(MOSS, "Moss"), mate("c".repeat(32), "Rosa"));
  takesMain();
  await open();
  document.querySelector(".chatp-mates-list")!.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, relatedTarget: document.body } as any));
  await lift();
  expect(document.querySelector(".chatp-drop")!.textContent).toBe("Make Moss main");
  expect(document.querySelector(".chatp-drop.over")).toBeNull();
  mouse("mousemove", document, 100, 50); await settled();
  expect(document.querySelector(".chatp-drop.over")).not.toBeNull();
  mouse("mouseup", document, 100, 50);
  await until(() => leads() === "Moss");
  expect(document.querySelector(".chatp-drop")).toBeNull();
  // One fading out is an earlier test's.
  const undo = await until(() => [...document.querySelectorAll<HTMLElement>(".toast:not(.leaving)")].find((t) => t.textContent!.includes("Moss is your main teammate on Chat"))?.querySelector<HTMLElement>(".toast-action"));
  expect(document.querySelector(".chatp-chat")!.getAttribute("aria-label")).toBe("Chat with Pip");
  await settled(60); // The drag takes the clicks of its first 50 ms after the drop.
  undo.click();
  await until(() => leads() === "Pip" && sent("/api/chat-page").length === 2, 5000);
  expect(sent("/api/chat-page")).toEqual([{ main: MOSS }, { main: PIP }]);
});

test("a drop elsewhere, Escape and a click change nothing; a click still opens the chat", async () => {
  chats.push(mate(MOSS, "Moss"));
  takesMain();
  await open();
  await lift();
  mouse("mouseup", document, 300, 400); await settled();
  expect(document.querySelector(".chatp-drop")).toBeNull();
  await new Promise((r) => setTimeout(r, 60));
  await lift();
  mouse("mousemove", document, 100, 50); await settled();
  document.dispatchEvent(new KeyboardEvent("keydown", { code: "Escape", key: "Escape", bubbles: true })); await settled();
  expect(document.querySelector(".chatp-drop")).toBeNull();
  // The button comes up over the same row: no click.
  mouse("mouseup", others()[0]); others()[0].click(); await settled();
  expect(leads()).toBe("Pip");
  expect(place.bot).toBeNull();
  expect(sent("/api/chat-page")).toEqual([]);
  await new Promise((r) => setTimeout(r, 60));
  mouse("mousedown", others()[0]); mouse("mouseup", others()[0]); others()[0].click();
  await until(() => place.bot === MOSS);
});

test("a change that can't be saved: the earlier main one stays, with the reason", async () => {
  chats.push(mate(MOSS, "Moss"));
  answers["PATCH "] = () => Response.json({ error: "The disk is full" }, { status: 500 });
  await open();
  await lift();
  mouse("mousemove", document, 100, 50); await settled();
  mouse("mouseup", document, 100, 50);
  await until(() => page().includes("The disk is full"));
  await until(() => leads() === "Pip");
  expect(document.querySelector(".toast:not(.leaving) .toast-action")).toBeNull();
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
  expect(lead().textContent).toBe("Pip, Main teammate, No messages yet");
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

test("on a phone Back counts the others' news and the list switches the chat", async () => {
  chats = [mate(PIP, "Pip", { fresh: 5 }), mate(MOSS, "Moss", { fresh: 2 })];
  await open({ phone: true });
  const top = document.querySelector<HTMLElement>(".chatp-back")!;
  expect(top.getAttribute("aria-label")).toBe("Back to teammates. 2 new from others");
  expect(top.parentElement!.querySelector("small")!.textContent).toBe("Main · Opus 5.6");
  expect(document.querySelector(".chatp-mate")).toBeNull();
  top.click();
  (await until(() => document.querySelectorAll<HTMLElement>(".chatp-directory .chatp-mate")[1])).click();
  await until(() => place.bot === MOSS);
  expect(document.querySelector(".modal")).toBeNull();
  document.querySelector<HTMLElement>(".chatp-back")!.click();
  (await until(() => button("New teammate"))).click();
  await until(() => button("Add teammate"));
  expect(document.querySelectorAll(".modal")).toHaveLength(1);
});

test("a ticket shows its state now, once with a button: what can't be answered here opens beside the chat", async () => {
  entries = [reply("r1", "Started.", { tickets: [named("Hours"), named("Old")], saved: "Ask before going live" }),
    { uuid: "n1", at, kind: "news", what: "asks", ...named("Hours"), text: "" }];
  tickets = [ticket("Hours", "asks", { ask: "Open on Sunday?" }), ticket("Old", "gone", { title: null })];
  await open();
  await until(() => document.querySelectorAll(".chat-log .tk").length > 1);
  // Its news follows the reply that started it: only the news has it, and the time only on the board's own line.
  expect([...document.querySelectorAll(".chat-log .tk-state")].map((e) => e.textContent)).toEqual(["Deleted", "Needs you"]);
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

test("an older line of the board keeps the ticket's name as a link, the newest says how it is now; only answers have a face", async () => {
  entries = [reply("r1", "Started."), { uuid: "n1", at, kind: "news", what: "asks", ...named("Hours"), text: "" }, said("u1", "Until 14:00"),
    { uuid: "n2", at, kind: "news", what: "ready", ...named("Hours"), text: "" }, reply("r2", "Have a look.")];
  tickets = [ticket("Hours", "working")];
  await open();
  await until(() => document.querySelectorAll(".chat-log .tk").length === 2);
  expect([...document.querySelectorAll(".chat-log .tk-state")].map((e) => e.textContent)).toEqual(["Working"]);
  document.querySelector<HTMLElement>(".chat-log .tk.name button")!.click();
  await until(() => place.ticket?.id === "Hours");
  expect([...document.querySelectorAll(".chat-log .turn")].map((e) => !!e.querySelector(".turn-av"))).toEqual([true, false, false, true]);
});

test("on a phone the ticket opens over the page", async () => {
  entries = [reply("r1", "Started.", { tickets: [named("Hours")] })];
  tickets = [ticket("Hours", "asks")];
  await open({ phone: true });
  (await until(() => button("Answer: Hours"))).click();
  await settled();
  expect([opened, place.ticket]).toEqual([["shop/Hours at its card"], null]);
});

const COVER = { question: "Which cover?", options: [{ label: "Pink roses", recommended: true }, { label: "Green leaves" }], multiSelect: false };
const asksForm = (id: string, questions: object[] = [COVER], question = "f1") => ticket(id, "asks", { ask: "Which cover?", answer: { ticketId: id, id: question, form: { key: "f0", questions } } });
const newsOf = (uuid: string, id: string) => ({ uuid, at, kind: "news", what: "asks", ...named(id), text: "" });
const pick = (label: string, box: ParentNode = document) => [...box.querySelectorAll<HTMLElement>(".qopt")].find((b) => b.textContent!.includes(label))!.click();
const states = () => [...document.querySelectorAll(".chat-log .tk-state")].map((e) => e.textContent);

test("a question is answered in the chat: the picks go to the ticket's chat with its id, and the row says what was answered", async () => {
  entries = [newsOf("n1", "Rose")];
  tickets = [asksForm("Rose")];
  answers["POST shop/tickets/Rose/chat"] = () => Response.json({ id: "Rose" });
  await open();
  const form = await until(() => document.querySelector<HTMLElement>(".chat-log .tk-answer .qcard"));
  // It came by itself: the keyboard stays where it was, and nothing else says the question.
  expect(form.contains(document.activeElement)).toBe(false);
  expect(page().match(/Which cover\?/g)).toHaveLength(1);
  // One question with one answer: the pick is the whole answer, as in the ticket.
  pick("Green leaves");
  await until(() => page().includes("You answered: Green leaves"));
  expect(sent("/tickets/Rose/chat")).toEqual([{ text: "My answers:\n- Which cover? → Green leaves (not your pick: Pink roses)", requestId: expect.any(String), typed: false, restartEligible: false, answers: "f1" }]);
  expect([states(), document.querySelector(".tk-answer"), place.ticket, opened]).toEqual([["Working"], null, null, []]);
  // Asked something else since: that is open to answer.
  tickets = [asksForm("Rose", [{ ...COVER, question: "Which boxes?" }], "f2")];
  await event({ type: "ticket.updated", ticket: { id: "Rose" } });
  await until(() => page().includes("Which boxes?"));
  expect(page()).not.toContain("You answered");
});

test("an answer that didn't go in keeps the picks and says why; the same one again is the same message", async () => {
  entries = [newsOf("n1", "Rose")];
  tickets = [asksForm("Rose")];
  answers["POST shop/tickets/Rose/chat"] = () => { throw new TypeError("offline"); };
  await open();
  await until(() => document.querySelector(".tk-answer .qcard"));
  pick("Green leaves");
  const why = await until(() => document.querySelector(".tk-answer [role=alert]"));
  expect(why.textContent).toContain("won't go in twice");
  // The ticket's own form reads the same saved picks.
  expect(localStorage.getItem("ckanban.qform.shop.Rose.f0")).toContain("Green leaves");
  answers["POST shop/tickets/Rose/chat"] = () => Response.json({ error: "This question was answered or has changed. Your answer was not sent." }, { status: 409 });
  (await until(() => !button("Send answer").disabled && button("Send answer"))).click();
  await until(() => document.querySelector(".tk-answer [role=alert]")?.textContent?.includes("answered or has changed"));
  expect(document.querySelector(".qopt.on")!.textContent).toContain("Green leaves");
  const ids = sent("/tickets/Rose/chat").map((b) => b.requestId);
  expect([ids.length, new Set(ids).size]).toEqual([2, 1]);
});

test("the row's line about an answer names its pictures, never their link", async () => {
  entries = [newsOf("n1", "Rose")];
  tickets = [asksForm("Rose")];
  answers["POST shop/tickets/Rose/chat"] = () => Response.json({ id: "Rose" });
  const src = (n: number) => `/api/attachments/${String(n).repeat(32)}.png`;
  localStorage.setItem("ckanban.qform.shop.Rose.f0", JSON.stringify({ v: {
    sig: JSON.stringify([["Which cover?", ["Pink roses", "Green leaves"]]]), step: 0, note: "", photos: [src(1), src(2)],
    answers: [{ picked: ["Green leaves"], tapped: true, otherOn: false, other: "", photos: [src(3)] }],
  }, at: Date.now() }));
  await open();
  (await until(() => button("Send answer"))).click();
  await until(() => page().includes("You answered: Green leaves (with a picture) · 2 pictures"));
  expect(page()).not.toContain("/api/attachments");
  expect(sent("/tickets/Rose/chat")[0].text).toBe(`My answers:\n- Which cover? → Green leaves\n  ![image](${src(3)}) (not your pick: Pink roses)\n\n![image](${src(1)})\n![image](${src(2)})`);
});

test("a question in words has a text box, with the ticket's own unsent message in it", async () => {
  entries = [{ ...newsOf("n1", "Log"), what: "stuck" }];
  tickets = [ticket("Log", "stuck", { ask: "Needs a login.", answer: { ticketId: "Task", id: "words:1", form: null } })];
  localStorage.setItem("ckanban.draft.shop.Task", JSON.stringify({ v: { typed: "The login is" }, at: Date.now() }));
  answers["POST shop/tickets/Task/chat"] = () => Response.json({ id: "Task" });
  await open();
  const words = await until(() => document.querySelector<HTMLTextAreaElement>(".tk-reply textarea"));
  expect(words.value).toBe("The login is");
  await type(words, "The login is in the safe");
  words.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  await until(() => page().includes("You answered: The login is in the safe"));
  // A task asked: its own chat gets the answer, as typed words.
  expect(sent("/tickets/Task/chat")[0]).toMatchObject({ text: "The login is in the safe", typed: true, answers: "words:1" });
});

test("an answer in words from the list leaves no unsent message in the ticket; one that didn't go in stays", async () => {
  all = [ticket("Log", "stuck", { ask: "Needs a login.", answer: { ticketId: "Log", id: "words:1", form: null } })];
  let fails = true;
  answers["POST shop/tickets/Log/chat"] = () => (fails ? Response.json({ error: "no" }, { status: 500 }) : Response.json({ id: "Log" }));
  await open();
  (await until(() => button("Answer: Log"))).click();
  const words = await until(() => document.querySelector<HTMLTextAreaElement>(".chatp-row .tk-reply textarea"));
  const send = () => words.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  await type(words, "It is in the safe");
  send();
  await until(() => document.querySelector(".chatp-row .tk-answer-error"));
  expect([words.value, localStorage.getItem("ckanban.draft.shop.Log")]).toEqual(["It is in the safe", expect.stringContaining("It is in the safe")]);
  fails = false;
  send();
  // The box closes with the answer.
  await until(() => !document.querySelector(".chatp-row .tk-reply"));
  await settled();
  expect(localStorage.getItem("ckanban.draft.shop.Log")).toBeNull();
});

const plan = (buttons: object[], more: object = {}) => ticket("Plan", "asks", { status: "planning", label: "New reply", ask: "Press Start work and I'll build it.", answer: { ticketId: "Plan", id: "words:1", form: null, buttons, ...more } });
const START = [{ do: "start", oneSession: true }, { do: "say", text: "Change something first" }];
const quick = () => [...document.querySelectorAll(".chat-log .quick-row button")].map((b) => b.textContent);

test("Start work in the row starts the ticket with one tap, for the question it stood under", async () => {
  entries = [newsOf("n1", "Plan")];
  tickets = [plan(START)];
  let go = () => {};
  answers["PATCH shop/tickets/Plan"] = () => new Promise<Response>((r) => { go = () => r(Response.json({ id: "Plan", status: "ready" })); });
  await open();
  await until(() => quick().length);
  expect(quick()).toEqual(["Start work", "Change something first"]);
  expect(document.querySelector(".chat-log .tk-reply textarea")).not.toBeNull();
  // One main button: Send isn't a second one.
  expect([...document.querySelectorAll(".chat-log .tk .btn.primary")].map((b) => b.textContent)).toEqual(["Start work"]);
  button("Start work").click();
  await until(() => quick()[0] === "Starting…");
  button("Starting…").click();
  go();
  await until(() => page().includes("You pressed Start work."));
  expect(sent("/tickets/Plan")).toEqual([{ status: "ready", sawStatus: "planning", oneSession: true, answers: "words:1" }]);
  expect([states(), quick(), sent("/tickets/Plan/chat")]).toEqual([["Working"], [], []]);
});

test("a tap on a ticket that has moved on starts nothing, and the row says so", async () => {
  entries = [newsOf("n1", "Plan")];
  tickets = [plan(START)];
  answers["PATCH shop/tickets/Plan"] = () => Response.json({ error: "The ticket has moved on, so this tap did nothing." }, { status: 409 });
  await open();
  (await until(() => button("Start work"))).click();
  await until(() => document.querySelector(".tk-answer [role=alert]")?.textContent?.includes("has moved on"));
  expect(page()).not.toContain("You pressed");
});

test("a suggested reply goes out as a tapped one and leaves what he is typing; held, it goes into the box", async () => {
  entries = [newsOf("n1", "Plan")];
  tickets = [plan(START)];
  localStorage.setItem("ckanban.draft.shop.Plan", JSON.stringify({ v: { typed: "Half a" }, at: Date.now() }));
  answers["POST shop/tickets/Plan/chat"] = () => Response.json({ error: "Not now." }, { status: 409 });
  await open();
  (await until(() => button("Send “Change something first”"))).click();
  await until(() => page().includes("Not now."));
  expect(sent("/tickets/Plan/chat")[0]).toMatchObject({ text: "Change something first", typed: false, answers: "words:1" });
  const words = () => document.querySelector<HTMLTextAreaElement>(".chat-log .tk-reply textarea")!.value;
  expect(words()).toBe("Half a");
  button("Send “Change something first”").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
  await until(() => words() === "Change something first");
  expect(sent("/tickets/Plan/chat")).toHaveLength(1);
});

for (const [what, label, call, body] of [
  ["retry", "Try again", "/tickets/Plan/chat", { text: RETRY, typed: false }],
  ["check", "Try again", "/tickets/Plan/done-check", { action: "retry" }],
  ["tryNow", "Try now", "/tickets/Plan/desk/try-now", {}],
] as const) test(`a stopped ticket goes on from its row: ${what}`, async () => {
  entries = [{ ...newsOf("n1", "Plan"), what: "stuck" }];
  tickets = [{ ...plan([{ do: what }], what === "retry" ? {} : { words: false }), state: "stuck", ask: null, label: "Limit hit" }];
  all = tickets;
  answers[`POST shop${call}`] = () => Response.json({ id: "Plan" });
  await open();
  await until(() => quick().length);
  // Without a text box nothing has to be opened first: the list has the button too.
  expect([!!document.querySelector(".chat-log .tk-reply"), !!document.querySelector(".chatp-row .quick-row")]).toEqual(what === "retry" ? [true, false] : [false, true]);
  if (what !== "retry") expect(document.querySelector(".chat-log .tk-ask")!.textContent).toBe("Limit hit");
  document.querySelector<HTMLElement>(".chat-log .quick-row button")!.click();
  await until(() => page().includes(`You pressed ${label}.`));
  expect(sent(call)[0]).toMatchObject({ ...body, answers: "words:1" });
});

test("what has to be read first opens the ticket at its card", async () => {
  entries = [newsOf("n1", "Plan")];
  tickets = [ticket("Plan", "asks", { label: "Review proposal", ask: null })];
  await open({ phone: true });
  (await until(() => button("Answer: Plan"))).click();
  await settled();
  expect(opened).toEqual(["shop/Plan at its card"]);
});

for (const where of [".chat-log", ".chatp-row"]) test(`a stuck ticket with a card to read opens at it, without a box: ${where}`, async () => {
  entries = [{ ...newsOf("n1", "Plan"), what: "stuck" }];
  tickets = [{ ...plan([{ do: "open" }], { words: false }), state: "stuck", ask: "I wrote a plan." }];
  all = tickets;
  const phone = where === ".chat-log";
  await open({ phone });
  const answer = await until(() => [...document.querySelectorAll<HTMLElement>(`${where} button`)].find((b) => b.getAttribute("aria-label") === "Answer: Plan"));
  expect(document.querySelector(".tk-answer")).toBeNull();
  answer.click();
  await until(() => place.ticket ?? opened[0]);
  expect([opened, place.ticket]).toEqual(phone ? [["shop/Plan at its card"], null] : [[], { board: "shop", id: "Plan" }]);
});

test("what the ticket did stands above its form, the thing to do in bold; without it only the form", async () => {
  entries = [newsOf("n1", "Cards")];
  tickets = [{ ...asksForm("Cards"), said: { text: "The gift cards work.", ask: "Please restart the Mac" } }];
  all = [tickets[0]];
  await open();
  await until(() => document.querySelector(".chat-log .qcard"));
  const lines = () => [...document.querySelectorAll(".chat-log .tk-words > span")].map((e) => e.textContent);
  expect(lines()).toEqual(["Cards", "The gift cards work.", "Please restart the Mac"]);
  expect(document.querySelector(".chat-log .tk-ask b")!.textContent).toBe("Please restart the Mac");
  // The list shows the question alone.
  expect(document.querySelector(".chatp-row")!.textContent).not.toContain("The gift cards work.");
  tickets = [asksForm("Cards")];
  await event({ type: "chatpage.updated", bot: PIP });
  await until(() => lines().length === 1);
});

test("a finished ticket's newest row keeps its result; an older place stays a name", async () => {
  entries = [reply("r1", "On it.", { tickets: [named("Menu")] }), said("u1", "Thanks"), { ...newsOf("n1", "Menu"), what: "done" }, { ...newsOf("n2", "Sign"), what: "done" }];
  tickets = [ticket("Menu", "done", { status: "done", ask: "Try this: Open the menu." }), ticket("Sign", "done", { status: "done" })];
  await open();
  (await until(() => document.querySelector<HTMLElement>(".chatp-news"))).click();
  await until(() => document.querySelector(".tk-result"));
  expect([...document.querySelectorAll(".chat-log .tk")].map((e) => [e.className, e.querySelector(".tk-ask")?.textContent ?? null])).toEqual([["tk name", null], ["tk full", "Try this: Open the menu."], ["tk", null]]);
});

test("the question stands once: in the ticket beside the chat, or in the list, else in the chat", async () => {
  entries = [newsOf("n1", "Rose")];
  tickets = [asksForm("Rose")];
  all = [asksForm("Rose")];
  await open();
  await until(() => document.querySelector(".chat-log .qcard"));
  (await until(() => button("Answer: Rose"))).click();
  await until(() => document.querySelector(".chatp-row .qcard"));
  expect(document.querySelectorAll(".qcard")).toHaveLength(1);
  button("Close: Rose").click();
  await until(() => document.querySelector(".chat-log .qcard"));
  expect(document.querySelectorAll(".qcard")).toHaveLength(1);
  document.querySelector<HTMLElement>(".chat-log .tk-go")!.click();
  await until(() => place.ticket);
  await settled();
  expect([document.querySelector(".chat-log .qcard"), document.querySelector(".tk.cur .tk-ask")!.textContent]).toEqual([null, "Which cover?"]);
});

test("the row he answers in stays while the chat names the ticket again below it", async () => {
  entries = [newsOf("n1", "Rose")];
  tickets = [{ ...asksForm("Rose"), at: new Date(Date.now() - 60_000).toISOString() }];
  await open();
  const own = await until(() => document.querySelector<HTMLTextAreaElement>(".chat-log .qother"));
  own.focus();
  await type(own, "Yellow");
  entries = [...entries, said("u1", "And?"), reply("r1", "It waits.", { tickets: [named("Rose")] })];
  await event({ type: "chatpage.updated", bot: PIP });
  await until(() => page().includes("It waits."));
  expect([document.activeElement === own, own.isConnected, document.querySelectorAll(".chat-log .tk.name")!.length]).toEqual([true, true, 1]);
  box().focus();
  await until(() => !own.isConnected);
  expect(document.querySelector<HTMLTextAreaElement>(".chat-log .qother")!.value).toBe("Yellow");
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

for (const touch of [true, false]) test(touch ? "on a touch screen a tap on Send closes the keyboard, also when it fails, and Retry doesn't open it" : "with a mouse the cursor stays in the box after Send", async () => {
  const media = window.matchMedia;
  window.matchMedia = ((q: string) => (q.includes("coarse") ? { matches: touch, addEventListener() {}, removeEventListener() {} } : media.call(window, q))) as never;
  try {
    await open({ phone: touch });
    const inBox = () => document.activeElement === box();
    const tap = async (label: string) => { button(label).click(); await settled(); };
    box().focus();
    await type(box(), "Hello");
    await tap("Send");
    await until(() => sent("/messages").length === 1);
    await settled();
    expect([inBox(), box().value]).toEqual([!touch, ""]);
    answers[`POST chats/${PIP}/messages`] = () => { throw new Error("offline"); };
    box().focus();
    await type(box(), "Second");
    await until(() => !button("Send").disabled);
    await tap("Send");
    await until(() => button("Retry failed message"));
    await settled();
    expect(inBox()).toBe(!touch);
    expect(page() + box().value).toContain("Second");
    delete answers[`POST chats/${PIP}/messages`];
    await tap("Retry failed message");
    await until(() => sent("/messages").length === 3);
    await settled();
    expect([inBox(), sent("/messages")[2].text]).toEqual([!touch, "Second"]);
  } finally { window.matchMedia = media; }
});

test("a keyboard the tap on Send closed stays closed: after the send, and when the reply starts and ends", async () => {
  const media = window.matchMedia;
  window.matchMedia = ((q: string) => (q.includes("coarse") ? { matches: true, addEventListener() {}, removeEventListener() {} } : media.call(window, q))) as never;
  try {
    await open({ phone: true });
    box().focus();
    await type(box(), "Hello");
    let opened = 0;
    box().addEventListener("focus", () => { opened++; });
    box().blur(); // the phone's own, before the click
    button("Send").click();
    await until(() => sent("/messages").length === 1);
    await settled();
    expect(opened).toBe(0);
    live = { ...live, running: true };
    await event({ type: "chat.updated", chat: live });
    await event({ type: "chat.draft", text: "On it" });
    live = { ...live, running: false };
    entries = [said("u1", "Hello"), reply("r1", "On it.")];
    await event({ type: "chat.updated", chat: live });
    await until(() => page().includes("On it."));
    await settled();
    expect(opened).toBe(0);
  } finally { window.matchMedia = media; }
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
  expect(sent("/messages")[1]).toEqual({ text: "Yes, go ahead", typed: false, answers: "r2" });
  expect(page()).not.toContain("ckanban-replies");
});

test("Retry stays when the board's news and a reminder come after a reply that was cut off, with its ticket under it; a new message takes it away", async () => {
  tickets = [ticket("Roses", "asks", { ask: "Which red?" }), ticket("Hours", "check")];
  const cut = [said("u1", "Go"), reply("r1", null, { incomplete: true, retry: "tok", tickets: [named("Hours")] })];
  entries = [...cut, { uuid: "n1", at, kind: "news", what: "asks", ...named("Roses"), text: "Which red?" }, { uuid: "m1", at, kind: "reminder", what: "reminder", text: "Call the printer" }];
  await open();
  await until(() => page().includes("Call the printer"));
  expect(document.querySelector('[data-entry="r1"]')!.nextElementSibling!.textContent).toContain("Hours");
  expect(button("Retry")).toBeDefined();
  button("Retry").click();
  await until(() => sent("/messages").length);
  expect(sent("/messages")).toEqual([{ retry: "tok" }]);
  entries = [said("u1", "Go"), reply("r1", null, { incomplete: true, retry: null, tickets: [named("Hours")] }), said("u2", "Something else")];
  await event({ type: "chat.updated", chat: live });
  await until(() => page().includes("Something else"));
  expect(button("Retry")).toBeUndefined();
});

const cutOff = () => [said("u1", "Go"), reply("r1", null, { incomplete: true, retry: "tok" })];
test("a cut-off reply says why; his own Stop has no reason to name", async () => {
  entries = cutOff();
  live.error = "The model is overloaded\nsecond line";
  await open();
  await until(() => page().includes("This reply was cut off: The model is overloaded"));
  expect(page()).not.toContain("second line");
  expect(button("Retry")).toBeDefined();
  live = { ...live, error: "Not logged in · Please run /login" };
  await event({ type: "chat.updated", chat: live });
  await until(() => page().includes("Claude is signed out. Sign in, then press Retry."));
  expect(page()).not.toContain("/login");
  expect(document.querySelectorAll(".error-line")).toHaveLength(1);
  live = { ...live, error: null };
  await event({ type: "chat.updated", chat: live });
  await until(() => page().includes("This reply was cut off."));
  expect(button("Retry")).toBeDefined();
});

const LIMIT = { error: "Pip is resting: Claude is out of usage until 1:44.", code: "account-out", ai: `teammate:${PIP}`, unsent: "Go" };
test("at a usage limit whose end the board knows, one line says the message goes on by itself, and when", async () => {
  const until144 = new Date(); until144.setHours(1, 44, 0, 0);
  if (until144.getTime() < Date.now()) until144.setDate(until144.getDate() + 1);
  entries = [...cutOff(), said("u2", "And this", { queued: true })];
  live.error = LIMIT.error;
  live.accountBlock = { ...LIMIT, until: until144.toISOString(), goesOn: true };
  await open();
  await until(() => page().includes("Pip is resting: Claude is out of usage until 1:44. Your messages go on by themselves then."));
  expect(page()).not.toContain("cut off");
  expect(button("Retry")).toBeUndefined();
  expect(button("Try again")).toBeDefined();
  expect(page()).toMatch(/Waiting · goes on at (\w+ \d+, )?1:44/);
  entries = cutOff();
  await event({ type: "chat.updated", chat: live });
  await until(() => page().includes("Your message goes on by itself then."));
  button("Try again").click();
  await until(() => sent("/messages").length);
  expect(sent("/messages")).toEqual([{ retry: "tok" }]);
});

test("at a limit without the board's word the page promises nothing, and has one button to try again", async () => {
  entries = [...cutOff(), said("u2", "And this", { queued: true })];
  live.error = LIMIT.error;
  live.accountBlock = { ...LIMIT, until: new Date(Date.now() + 3_600_000).toISOString() };
  await open();
  await until(() => page().includes(LIMIT.error));
  expect(page()).not.toMatch(/by itself|goes on at/);
  expect(page()).toContain("This reply was cut off.");
  expect(button("Try again")).toBeDefined();
  expect(button("Retry")).toBeUndefined();
});

const ASKS = 'Which one first?\n<ckanban-replies>["Roses: red", "Hours: Friday", "Later"]</ckanban-replies>';
const taps = () => [...document.querySelectorAll(".quick-reply")].map((b) => b.textContent);
const news = (uuid: string, id: string, what: string) => ({ uuid, at: new Date(Date.now() + 1000).toISOString(), kind: "news", what, ...named(id), text: "News" });
test("a stopped question says to press Try again, before and after the limit ends, and so does what waits behind it", async () => {
  entries = [...cutOff(), said("u2", "And this", { queued: true })];
  live.error = LIMIT.error;
  live.accountBlock = { ...LIMIT, until: new Date(Date.now() + 1500).toISOString() };
  await open();
  await until(() => page().includes(`${LIMIT.error} Then press Try again.`));
  expect(page()).toContain("Waiting · goes after Try again");
  await until(() => page().includes("The limit should be over. Press Try again."), 5000);
  expect(page()).not.toContain("is resting");
  // Only the words changed: nothing was sent.
  expect(sent("/messages")).toEqual([]);
  button("Try again").click();
  await until(() => sent("/messages").length);
  expect(sent("/messages")).toEqual([{ retry: "tok" }]);
});

test("a promise the server didn't keep two minutes after the end isn't repeated", async () => {
  entries = [...cutOff(), said("u2", "And this", { queued: true })];
  live.error = LIMIT.error;
  live.accountBlock = { ...LIMIT, until: new Date(Date.now() - 100_000).toISOString(), goesOn: true };
  await open();
  await until(() => page().includes("Your messages go on by themselves then."));
  live = { ...live, accountBlock: { ...live.accountBlock, until: new Date(Date.now() - 121_000).toISOString() } };
  await event({ type: "chat.updated", chat: live });
  await until(() => page().includes("The limit should be over. Press Try again."));
  expect(page()).not.toMatch(/by themselves|goes on at/);
  expect(page()).toContain("Waiting · goes after Try again");
});

const signIn = (loggedIn: boolean) => ({ status: { checked: true, checkedAt: at, loggedIn, expiresAt: null, daysLeft: null, warning: loggedIn ? null : "signed-out" }, login: null });
test("once Claude is signed in again the strip says so, and keeps its button", async () => {
  entries = cutOff();
  live.error = "Claude is signed out.";
  live.accountBlock = { ...LIMIT, error: live.error, code: "account-signed-out", until: null };
  let now = signIn(false);
  const plain = globalThis.fetch;
  globalThis.fetch = (async (path: string, init?: RequestInit) => (String(path).endsWith("/api/claude-signin") ? Response.json(now) : plain(path, init))) as unknown as typeof fetch;
  await open();
  await until(() => page().includes("Claude is signed out."));
  expect(page()).not.toContain("signed in again");
  now = signIn(true);
  await event({ type: "claude-signin.updated", state: now });
  await until(() => page().includes("Claude is signed in again. Press Try again."));
  expect(page()).not.toContain("Claude is signed out.");
  button("Try again").click();
  await until(() => sent("/messages").length);
  expect(sent("/messages")).toEqual([{ retry: "tok" }]);
});

test("a check from before the reply failed doesn't say that Claude is signed in again; a later one does", async () => {
  entries = cutOff();
  live.error = "Claude Code isn't signed in. Tap Sign in on the board, then press Try again.";
  const held = Date.now() - 5000;
  live.accountBlock = { ...LIMIT, error: live.error, code: "account-signed-out", until: null, provider: "claude", at: new Date(held).toISOString() };
  const checked = (ms: number) => ({ ...signIn(true), status: { ...signIn(true).status, checkedAt: new Date(ms).toISOString() } });
  const plain = globalThis.fetch;
  globalThis.fetch = (async (path: string, init?: RequestInit) => (String(path).endsWith("/api/claude-signin") ? Response.json(checked(held - 180_000)) : plain(path, init))) as unknown as typeof fetch;
  await open();
  await until(() => page().includes(live.error));
  await Bun.sleep(50);
  expect(page()).toContain(live.error);
  await event({ type: "claude-signin.updated", state: checked(held + 4000) });
  await until(() => page().includes("Claude is signed in again. Press Try again."));
});

/** The board refuses a message because Claude is signed out, as `POST .../messages` says it. */
const refusal = () => Response.json({ accountBlock: { error: "Pip can't answer now: Claude is signed out.", code: "account-signed-out", ai: `teammate:${PIP}`, until: null, at: new Date().toISOString() } }, { status: 202 });
const withSignIn = async (run: (set: (loggedIn: boolean) => Promise<void>) => Promise<void>) => {
  let now: any = signIn(false);
  const plain = globalThis.fetch;
  globalThis.fetch = (async (path: string, init?: RequestInit) => (String(path).endsWith("/api/claude-signin") ? Response.json(now) : plain(path, init))) as unknown as typeof fetch;
  await run(async (loggedIn) => {
    now = { ...signIn(loggedIn), status: { ...signIn(loggedIn).status, checkedAt: new Date(Date.now() + 5).toISOString() } };
    await event({ type: "claude-signin.updated", state: now });
  });
};
test("a second message refused while one is held: the held one keeps its Try again, and after signing in the line says to press it", () => withSignIn(async (set) => {
  entries = cutOff();
  live.error = "Claude is signed out. Sign in, then press Try again.";
  live.accountBlock = { ...LIMIT, error: live.error, code: "account-signed-out", until: null, provider: "claude", at: new Date(Date.now() - 1000).toISOString() };
  answers[`POST chats/${PIP}/messages`] = refusal;
  await open();
  await type(box(), "And eggs");
  await enter();
  await until(() => page().includes("Your new message is still in the box."));
  expect(box().value).toBe("And eggs");
  expect(page()).toContain(live.error);
  expect(button("Try again")).toBeDefined();
  expect(document.querySelectorAll(".send-recovery")).toHaveLength(1);
  await set(true);
  await until(() => page().includes("Claude is signed in again. Press Try again. Your new message is still in the box."));
  delete answers[`POST chats/${PIP}/messages`];
  button("Try again").click();
  await until(() => sent("/messages").length === 2);
  expect(sent("/messages")[1]).toEqual({ retry: "tok" });
  expect(box().value).toBe("And eggs");
}));

test("a refusal alone goes away once Claude is signed in again; one for another reason stays", () => withSignIn(async (set) => {
  answers[`POST chats/${PIP}/messages`] = refusal;
  await open();
  await type(box(), "And eggs");
  await enter();
  await until(() => page().includes("Pip can't answer now: Claude is signed out."));
  await set(true);
  await until(() => !page().includes("Claude is signed out."));
  expect(box().value).toBe("And eggs");
  answers[`POST chats/${PIP}/messages`] = () => Response.json({ error: "The board is full." }, { status: 409 });
  await enter();
  await until(() => page().includes("The board is full."));
  await set(false); await set(true);
  await settled(50);
  expect(page()).toContain("The board is full.");
}));

test("held by Claude and moved to an AI that is signed out too: the refusal says so", async () => {
  chats = [mate(PIP, "Pip", { runsOn: { ai: "codex", aiName: "Codex", model: null, effort: null, modelLabel: null } })];
  entries = cutOff();
  live.accountBlock = { ...LIMIT, error: "Claude is signed out.", code: "account-signed-out", until: null, provider: "claude", at };
  answers[`POST chats/${PIP}/messages`] = () => Response.json({ accountBlock: { error: "Codex isn't signed in.", code: "account-signed-out", ai: `teammate:${PIP}`, until: null } }, { status: 202 });
  await open();
  await until(() => page().includes("Now on Codex. Press Try again."));
  await type(box(), "And eggs");
  await enter();
  await until(() => page().includes("Codex isn't signed in."));
});

test("another AI's sign-out isn't over because Claude is signed in", async () => {
  chats = [mate(PIP, "Pip", { runsOn: { ai: "codex", aiName: "Codex", model: null, effort: null, modelLabel: null } })];
  entries = cutOff();
  live.error = "Codex isn't signed in. Run `codex login` in a terminal, then press Try again.";
  live.accountBlock = { ...LIMIT, error: live.error, code: "account-signed-out", until: null, provider: "codex" };
  await open();
  const words = "Codex isn't signed in. Run codex login in a terminal, then press Try again.";
  await until(() => page().includes(words));
  expect(document.querySelector(".qc-block code")?.textContent).toBe("codex login");
  await event({ type: "claude-signin.updated", state: signIn(true) });
  expect(page()).toContain(words);
  expect(page()).not.toContain("signed in again");
});

test("a teammate moved to another AI: the strip says what happens now, not what the old one said", async () => {
  chats = [mate(PIP, "Pip", { runsOn: { ai: "claude", aiName: "Claude", model: null, effort: null, modelLabel: null } })];
  entries = [...cutOff(), said("u2", "And this", { queued: true })];
  live.error = "Pip is resting: Codex is out of usage until 1:44.";
  // Its end is over long ago, or far off: on the new AI neither counts.
  live.accountBlock = { ...LIMIT, error: live.error, provider: "codex", until: new Date(Date.now() - 900_000).toISOString(), goesOn: true };
  await open();
  await until(() => page().includes("Now on Claude. Your messages go on in a moment."));
  expect(page()).toContain("Waiting · goes on in a moment");
  expect(page()).not.toMatch(/Codex|cut off|by themselves/);
  const { goesOn: _, ...waits } = live.accountBlock;
  live = { ...live, accountBlock: waits };
  await event({ type: "chat.updated", chat: live });
  await until(() => page().includes("Now on Claude. Press Try again."));
  expect(page()).toContain("Waiting · goes after Try again");
  // A sign-out of the old AI: Claude being signed in says nothing about it.
  live = { ...live, accountBlock: { ...waits, code: "account-signed-out", until: null } };
  await event({ type: "chat.updated", chat: live });
  await event({ type: "claude-signin.updated", state: signIn(true) });
  expect(page()).toContain("Now on Claude. Press Try again.");
  expect(page()).not.toContain("signed in again");
  // The same AI again (another model of it): its own words.
  live = { ...live, accountBlock: { ...waits, provider: "claude", until: new Date(Date.now() + 3_600_000).toISOString() } };
  await event({ type: "chat.updated", chat: live });
  await until(() => page().includes("Then press Try again."));
});

test("an older reply that failed keeps its red line while a later message waits for a limit", async () => {
  entries = [...cutOff(), said("u2", "And this"), { ...cutOff().at(-1), uuid: "r2", retry: "tok2" }];
  entries[1] = { ...entries[1], retry: null };
  live.error = LIMIT.error;
  live.accountBlock = { ...LIMIT, until: new Date(Date.now() + 3_600_000).toISOString(), goesOn: true };
  await open();
  await until(() => page().includes("Your message goes on by itself then."));
  // One for the older reply; the one that waits has no row.
  expect(document.querySelectorAll(".error-line")).toHaveLength(1);
  expect(page()).toContain("This reply was cut off.");
  expect(button("Retry")).toBeUndefined();
});

test("a waiting reply that had handed out a ticket keeps its row without a red line", async () => {
  entries = [...cutOff().slice(0, -1), { ...cutOff().at(-1), tickets: [named("t_1")] }];
  live.error = LIMIT.error;
  live.accountBlock = { ...LIMIT, until: new Date(Date.now() + 3_600_000).toISOString(), goesOn: true };
  await open();
  await until(() => page().includes("Your message goes on by itself then."));
  expect(document.querySelectorAll(".error-line")).toHaveLength(0);
});

test("the answers to tap stay under their question when news comes, until he writes", async () => {
  tickets = [ticket("Roses", "asks"), ticket("Hours", "asks"), ticket("Boxes", "check")];
  entries = [said("u1", "What needs me?"), reply("r1", ASKS)];
  await open();
  await until(() => taps().length === 3);
  entries = [...entries, news("n1", "Boxes", "ready"), { uuid: "m1", at, kind: "reminder", what: "reminder", text: "Call the printer" }];
  await event({ type: "chat.updated", chat: live });
  await until(() => page().includes("Call the printer"));
  expect(taps()).toEqual(["Roses: red", "Hours: Friday", "Later"]);
  const log = document.querySelector(".chat-log")!.textContent!;
  expect(log.indexOf("Later")).toBeLessThan(log.indexOf("Boxes"));
  entries = [...entries, said("u2", "Something else")];
  await event({ type: "chat.updated", chat: live });
  await until(() => page().includes("Something else"));
  expect(taps()).toEqual([]);
});

test("an answer for a ticket that has moved on, asks something new, or that he answered here isn't offered again", async () => {
  tickets = [ticket("Roses", "asks", { answer: { ticketId: "Roses", id: "q1", form: null } }), ticket("Hours", "asks")];
  // The tickets stand in the view because the chat named them.
  entries = [reply("r0", "Two wait.", { tickets: [named("Roses"), named("Hours")] }), said("u1", "What needs me?"), reply("r1", ASKS)];
  await open();
  await until(() => taps().length === 3);
  noteAnswer("shop/Roses", { id: "q1", text: "Pink" });
  await until(() => taps().length === 2);
  expect(taps()).toEqual(["Hours: Friday", "Later"]);
  tickets = [tickets[0], ticket("Hours", "working", { at: new Date(Date.now() + 1000).toISOString() })];
  await event({ type: "chat.updated", chat: live });
  await until(() => taps().length === 1);
  // It asks again, something else: the news of that stands below.
  tickets = [tickets[0], ticket("Hours", "asks")];
  entries = [...entries, news("n1", "Hours", "asks")];
  await event({ type: "chat.updated", chat: live });
  await until(() => document.querySelector("[data-entry=n1]"));
  expect(taps()).toEqual(["Later"]);
});

test("an answer about a ticket that waited for a check when it was offered stays", async () => {
  tickets = [ticket("Roses", "check", { at: new Date(Date.now() - 60_000).toISOString() })];
  entries = [reply("r1", 'Fine?\n<ckanban-replies>["Roses: yes, mark it done"]</ckanban-replies>', { tickets: [named("Roses")] })];
  await open();
  await until(() => taps().length === 1);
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
  expect(sent("/messages")).toEqual(Array(2).fill({ text: "Yes, go ahead", typed: false, answers: "r2" }));
  expect(new Set(sentIds()).size).toBe(1);
});

const again = async () => {
  root.unmount(); document.body.innerHTML = "";
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await open();
};
test("a message sent without network stays after a reload, isn't sent by itself, and Retry repeats its id; one that had gone in leaves no bubble", async () => {
  answers[`POST chats/${PIP}/messages`] = () => { throw new Error("offline"); };
  await open();
  await type(box(), "Order flour");
  await enter();
  await until(() => page().includes("Retry is safe: it won't go in twice."));
  expect(Object.keys(localStorage).filter((k) => k.startsWith("ckanban.sending."))).toHaveLength(1);
  await again();
  await until(() => page().includes("Retry is safe: it won't go in twice."));
  expect(document.querySelector(".send-recovery")!.textContent).toContain("Order flour");
  // The board is back, and the first try had gone in.
  entries = [said("u1", "Order flour"), reply("r1", "Ordered.")];
  answers[`POST chats/${PIP}/messages`] = () => Response.json({ ...live, sentBefore: at }, { status: 202 });
  source.onopen?.();
  await event({ type: "chat.updated", chat: live });
  await until(() => page().includes("Ordered."));
  expect(sent("/messages")).toHaveLength(1);
  button("Retry failed message").click();
  await until(() => !document.querySelector(".send-recovery"));
  await settled(50);
  expect(sent("/messages")).toEqual(Array(2).fill({ text: "Order flour", typed: true }));
  expect(new Set(sentIds()).size).toBe(1);
  expect(sentIds()[0]).toMatch(/^[0-9a-f-]{36}$/);
  expect(document.querySelectorAll(".conv-msg.user")).toHaveLength(1);
  expect(Object.keys(localStorage).filter((k) => k.startsWith("ckanban.sending."))).toEqual([]);
});

const LATE = "This question was answered or has changed. Your answer was not sent.";
const stopButton = () => document.querySelector<HTMLButtonElement>(".go-btn.stop")!;
const late = () => Response.json({ error: LATE }, { status: 409 });
const hold = async (el: Element) => { el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })); await settled(); };
test("an answer tapped too late says so and is read again; at Retry too, and then no Retry is left", async () => {
  entries = [said("u1", "Go"), reply("r2", 'Shall I?\n<ckanban-replies>["Yes, go ahead"]</ckanban-replies>')];
  answers[`POST chats/${PIP}/messages`] = () => { entries = [...entries, said("u2", "No"), reply("r3", "Fine, I won't.")]; return late(); };
  await open();
  (await until(() => document.querySelector<HTMLElement>(".quick-reply"))).click();
  await until(() => page().includes(LATE) && page().includes("Fine, I won't."));
  expect(button("Retry failed message")).toBeUndefined();
  button("Dismiss").click(); await settled();
  expect(page()).not.toContain(LATE);
  // The network was away at the first try.
  entries = [reply("r4", 'And now?\n<ckanban-replies>["Yes, now"]</ckanban-replies>')];
  answers[`POST chats/${PIP}/messages`] = () => { throw new Error("offline"); };
  await event({ type: "chat.updated", chat: live });
  (await until(() => document.querySelector<HTMLElement>(".quick-reply"))).click();
  const retry = await until(() => button("Retry failed message"));
  answers[`POST chats/${PIP}/messages`] = late;
  retry.click();
  await until(() => page().includes(LATE));
  expect(button("Retry failed message")).toBeUndefined();
  expect(document.querySelectorAll(".send-recovery")).toHaveLength(1);
  expect(sent("/messages").at(-1)).toEqual({ text: "Yes, now", typed: false, answers: "r4" });
});

test("a suggested answer put in the box names its reply while it is unchanged; told that it came too late, he can still send the words", async () => {
  entries = [reply("r2", 'Shall I?\n<ckanban-replies>["Yes, go ahead"]</ckanban-replies>')];
  await open();
  const chip = () => until(() => document.querySelector<HTMLElement>(".quick-reply"));
  await hold(await chip());
  await until(() => box().value === "Yes, go ahead");
  await type(box(), "Yes, go ahead on Friday");
  await enter();
  await until(() => sent("/messages").length === 1);
  expect(sent("/messages")[0]).toEqual({ text: "Yes, go ahead on Friday", typed: true });
  root.unmount(); document.body.innerHTML = "";
  root = createRoot(document.body.appendChild(document.createElement("div")));
  answers[`POST chats/${PIP}/messages`] = late;
  await open();
  await hold(await chip());
  await enter();
  await until(() => page().includes(LATE));
  expect(sent("/messages")[1]).toEqual({ text: "Yes, go ahead", typed: false, answers: "r2" });
  // The words are back, and sending them after that is a message of its own.
  expect(box().value).toBe("Yes, go ahead");
  delete answers[`POST chats/${PIP}/messages`];
  await enter();
  await until(() => sent("/messages").length === 3);
  expect(sent("/messages")[2]).toEqual({ text: "Yes, go ahead", typed: false });
});

test("Stop right after one reply followed another means the one he saw; when that had ended he is told, and the next press stops the new one", async () => {
  live = { ...live, running: true, reply: "one" };
  entries = [said("u1", "First"), said("u2", "Second", { queued: true })];
  await open();
  await settled(850); // Stop takes no tap right after it came.
  live = { ...live, reply: "two" };
  await event({ type: "chat.updated", chat: live });
  // The page knows of the new one at once; what he sees changes half a second later, and only then his moment begins.
  await settled(850);
  answers[`POST chats/${PIP}/stop`] = () => Response.json({ ok: true, stopped: false });
  stopButton().click();
  await until(() => page().includes("That reply had just ended. Press Stop again to stop the next one."));
  expect(page()).not.toContain("Stopping…");
  answers[`POST chats/${PIP}/stop`] = () => Response.json({ ok: true, stopped: true });
  (await until(() => stopButton() && !stopButton().disabled && stopButton())).click();
  await until(() => sent("/stop").length === 2);
  expect(sent("/stop")).toEqual([{ reply: "one" }, { reply: "two" }]);
  await until(() => page().includes("Stopping…"));
  // The next in line starts: it isn't the one being stopped, and after a moment Stop means it.
  live = { ...live, reply: "three" };
  await event({ type: "chat.updated", chat: live });
  await until(() => !page().includes("Stopping…"));
  await settled(1500);
  stopButton().click();
  await until(() => sent("/stop").length === 3);
  expect(sent("/stop")[2]).toEqual({ reply: "three" });
});

test("a board from before the replies' own ids: Stop stops whatever runs", async () => {
  live = { ...live, running: true };
  await open();
  await settled(850);
  answers[`POST chats/${PIP}/stop`] = () => Response.json({ ok: true });
  stopButton().click();
  await until(() => sent("/stop").length === 1);
  await settled(20);
  expect(sent("/stop")).toEqual([{}]);
  expect(page()).toContain("Stopping…");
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

test("news counts as read only while somebody uses the window: after 3 minutes without a touch it waits for the next one", async () => {
  await open();
  const real = Date.now;
  try {
    Date.now = () => real() + 180_000;
    chats = [mate(PIP, "Pip", { fresh: 1 })];
    await event({ type: "chatpage.updated", bot: PIP });
    await until(() => document.querySelector(".chatp-mate .chatp-fresh"));
    await settled(50);
    expect(sent("/seen")).toEqual([]);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Shift" }));
    await until(() => sent("/seen").length === 1);
    // In use, the next news is read at once.
    chats = [mate(PIP, "Pip", { fresh: 2 })];
    await event({ type: "chatpage.updated", bot: PIP });
    await until(() => sent("/seen").length === 2);
  } finally { Date.now = real; }
});

const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
const told = (id: string, min: number) => ({ uuid: `n-${id}`, at: ago(min), kind: "news", what: "ready", board: "shop", ticketId: id, title: id, text: "" });
/** The chat's time lines and what stands in it, in order. */
const inOrder = () => [...document.querySelectorAll(".chat-log .time-divider, .chat-log .tk-title, .chat-log .tk.name, .chat-log .conv-msg.user")].map((e) => e.classList.contains("time-divider") ? (/^New · /.test(e.textContent!) ? "NEW" : "time") : e.textContent!.trim());
/** The board's news in a row stands in one line: opened, as a click does. */
const unfold = () => document.querySelectorAll<HTMLElement>(".chatp-news[aria-expanded=false]").forEach((b) => b.click());
const shows = (id: string) => until(() => { unfold(); return inOrder().includes(id); });
const setVisible = (v: "visible" | "hidden") => {
  Object.defineProperty(document, "visibilityState", { value: v, configurable: true });
  document.dispatchEvent(new Event("visibilitychange"));
};

const lastSaid = (min: number, from = "teammate") => ({ at: ago(min), from, text: "Which one do you like?" });
const dots = () => [...document.querySelectorAll(".chatp-mate:has(.chatp-newreply)")].map((e) => e.querySelector("b")!.textContent);

test("a reply that came while he was in another chat has a dot, never the open chat; opening it posts seen once and the dot goes", async () => {
  chats = [mate(PIP, "Pip", { last: lastSaid(3), seenAt: ago(1) }), mate(MOSS, "Moss", { last: lastSaid(1), seenAt: ago(5) })];
  await open();
  expect(dots()).toEqual(["Moss"]);
  const row = document.querySelectorAll<HTMLElement>(".chatp-mate")[1];
  expect(row.textContent).toMatch(/^Moss, on Opus 5\.6, new reply, \d\d:\d\d, Which one do you like\?/);
  expect(row.classList.contains("unread")).toBe(true);
  expect(sent("/seen")).toEqual([]);
  row.click();
  await until(() => sent("/seen").length === 1);
  expect(calls.find((c) => c.path.endsWith("/seen"))!.path).toContain(MOSS);
  // Its own chat never has the dot, also before the board knows of the look.
  expect(dots()).toEqual([]);
  chats = [chats[0], { ...chats[1], seenAt: ago(0) }];
  await event({ type: "chatpage.updated", bot: MOSS });
  await settled(400);
  document.querySelector<HTMLElement>(".chatp-lead")!.click();
  await until(() => place.bot === PIP);
  await settled();
  expect(dots()).toEqual([]);
  expect(sent("/seen")).toHaveLength(1);
});

test("the main tile has the dot too; none after his own message, on an older board, or beside a count", async () => {
  chats = [mate(PIP, "Pip", { last: lastSaid(1), seenAt: null }), mate(MOSS, "Moss", { last: lastSaid(1), seenAt: ago(5) })];
  await open();
  document.querySelectorAll<HTMLElement>(".chatp-mate")[1].click();
  await until(() => place.bot === MOSS && dots().includes("Pip"));
  const now = async (more: object) => {
    chats = [mate(PIP, "Pip", more), chats[1]];
    const reads = calls.filter((c) => c.path === "/api/chat-page").length;
    await event({ type: "chatpage.updated", bot: PIP });
    await until(() => calls.filter((c) => c.path === "/api/chat-page").length > reads);
    await settled(20);
    return dots();
  };
  expect(await now({ last: lastSaid(1, "you"), seenAt: ago(5) })).toEqual([]);
  expect(await now({ last: lastSaid(1), seenAt: ago(5) })).toEqual(["Pip"]);
  expect(await now({ last: lastSaid(1) })).toEqual([]);
  expect(await now({ last: lastSaid(1), seenAt: ago(5), fresh: 2 })).toEqual([]);
  expect(document.querySelector(".chatp-lead .chatp-fresh")!.textContent).toBe("2");
});

test("a second reply while he looks is seen too", async () => {
  chats = [mate(PIP, "Pip", { last: lastSaid(2), seenAt: ago(5) })];
  await open();
  await until(() => sent("/seen").length === 1);
  // It comes before the board has said that the first one was seen.
  chats = [mate(PIP, "Pip", { last: lastSaid(0), seenAt: ago(5) })];
  await event({ type: "chat.updated" });
  await until(() => sent("/seen").length === 2);
});

test("on a phone the button has the dot for a new reply of another, and says whose; with news only the count", async () => {
  const ROSA = "c".repeat(32);
  chats = [mate(PIP, "Pip"), mate(MOSS, "Moss", { last: lastSaid(1), seenAt: null })];
  await open({ phone: true });
  const top = () => document.querySelector<HTMLElement>(".chatp-back")!;
  const label = "Back to teammates";
  expect(top().getAttribute("aria-label")).toBe(`${label}. New reply from Moss`);
  expect(top().querySelector(".chatp-newreply")).not.toBeNull();
  chats = [...chats, mate(ROSA, "Rosa", { last: lastSaid(1), seenAt: null })];
  await event({ type: "chatpage.updated", bot: ROSA });
  await until(() => top().getAttribute("aria-label") === `${label}. New reply from Moss and Rosa`);
  chats = [chats[0], chats[1], mate(ROSA, "Rosa", { fresh: 2 })];
  await event({ type: "chatpage.updated", bot: ROSA });
  await until(() => top().getAttribute("aria-label") === `${label}. 2 new from others`);
  expect(top().querySelector(".chatp-newreply")).toBeNull();
});

test("in a narrow window the Teammates button counts the others' news, else has the dot and says whose; nothing for the open chat or on All tickets", async () => {
  window.happyDOM.setInnerWidth(1000);
  const ROSA = "c".repeat(32);
  const replied = { last: lastSaid(1), seenAt: null };
  chats = [mate(PIP, "Pip", { ...replied, fresh: 3 }), mate(MOSS, "Moss")];
  await open();
  const other = () => document.querySelector<HTMLElement>(".chatp-other")!;
  const now = async (list: any[], label: string | null) => {
    chats = list;
    const reads = calls.filter((c) => c.path === "/api/chat-page").length;
    await event({ type: "chatpage.updated", bot: MOSS });
    await until(() => calls.filter((c) => c.path === "/api/chat-page").length > reads);
    await until(() => other().getAttribute("aria-label") === label);
    return [other().textContent!.trim(), !!other().querySelector(".chatp-newreply")];
  };
  // A long name needs the space the Teammates label takes. Happy DOM has no layout.
  const name = document.querySelector<HTMLElement>(".chatp-edit-label > span")!;
  let width = 110;
  Object.defineProperties(name, { scrollWidth: { value: 124 }, clientWidth: { get: () => width } });
  window.dispatchEvent(new Event("resize"));
  expect(other().hasAttribute("data-compact")).toBe(true);
  expect(other().title).toBe("Teammates");
  width = 124;
  window.dispatchEvent(new Event("resize"));
  expect(other().hasAttribute("data-compact")).toBe(false);
  // Only the open chat has something new.
  expect([other().textContent!.trim(), other().getAttribute("aria-label"), other().querySelector(".chatp-newreply, .chatp-fresh")]).toEqual(["Teammates", null, null]);
  expect(await now([chats[0], mate(MOSS, "Moss", replied)], "Teammates. New reply from Moss")).toEqual(["Teammates", true]);
  const both = [chats[0], mate(MOSS, "Moss", replied), mate(ROSA, "Rosa", { fresh: 2 })];
  expect(await now(both, "Teammates. 2 new from others")).toEqual(["Teammates2", false]);
  other().click();
  await until(() => document.querySelector(".chatp-mates"));
  expect([other().textContent!.trim(), other().getAttribute("aria-label"), other().querySelector(".chatp-newreply, .chatp-fresh")]).toEqual(["All tickets", null, null]);
  other().click();
  await until(() => !document.querySelector(".chatp-mates"));
  expect(await now([chats[0], mate(MOSS, "Moss")], null)).toEqual(["Teammates", false]);
});

test("the empty chat asks for work when the teammate has a job, and for its job when it has none", async () => {
  chats = [mate(PIP, "Pip"), mate(MOSS, "Moss", { does: "Looks after both shops' websites" })];
  await open();
  const empty = () => document.querySelector(".chatp-empty")?.textContent;
  await until(() => empty());
  expect(empty()).toBe("Tell Pip what it looks afterIt keeps that in mind, gives the work to tickets on any board, and tells you here when one needs you.");
  document.querySelectorAll<HTMLElement>(".chatp-mate")[1].click();
  await until(() => empty()?.includes("Moss"));
  expect(empty()).toBe("Give Moss something to doIt hands the work to tickets on any board, and tells you here when one needs you.");
});

test("a New line stands where the news since the last look begins, and stays once it counts as read", async () => {
  chats = [mate(PIP, "Pip", { fresh: 3, seenAt: ago(8) })];
  entries = [told("a", 12), told("b", 11), told("c", 10), { ...said("u", "Good night"), at: ago(7) }, told("d", 6), told("e", 5), told("f", 4)];
  await open();
  const want = ["time", "a", "b", "c", "Good night", "NEW", "d", "e", "f"];
  await shows("f");
  expect(inOrder()).toEqual(want);
  await until(() => sent("/seen").length === 1);
  chats = [mate(PIP, "Pip", { fresh: 0, seenAt: ago(0) })];
  await event({ type: "chatpage.updated", bot: PIP });
  await settled(400);
  expect(inOrder()).toEqual(want);
  // While he looks: no other line, and this one stays.
  entries = [...entries, told("g", 0)];
  chats = [mate(PIP, "Pip", { fresh: 1, seenAt: ago(0.01) })];
  await event({ type: "chatpage.updated", bot: PIP });
  await shows("g");
  expect(inOrder()).toEqual([...want, "g"]);
});

test("in a row of news the New line stands between the old and the new; without a last look there is none", async () => {
  entries = ["a", "b", "c", "d", "e", "f"].map((id, i) => told(id, 9 - i));
  chats = [mate(PIP, "Pip", { fresh: 3, seenAt: ago(6.5) })];
  await open();
  await shows("f");
  expect(inOrder()).toEqual(["time", "a", "b", "c", "NEW", "d", "e", "f"]);
  root.unmount(); document.body.innerHTML = "";
  root = createRoot(document.body.appendChild(document.createElement("div")));
  chats = [mate(PIP, "Pip", { fresh: 6, seenAt: null })];
  await open();
  await shows("f");
  expect(inOrder()).toEqual(["time", "a", "b", "c", "d", "e", "f"]);
});

test("news while he looks makes no New line; news while the window is hidden, or nobody was there for 10 minutes, does", async () => {
  entries = [told("a", 9)];
  chats = [mate(PIP, "Pip", { seenAt: ago(1) })];
  const more = async (id: string, seenAt: string) => {
    entries = [...entries, told(id, 0)];
    chats = [mate(PIP, "Pip", { fresh: 1, seenAt })];
    await event({ type: "chatpage.updated", bot: PIP });
    await shows(id);
    await settled(400);
  };
  await open();
  await shows("a");
  await more("b", ago(1));
  expect(inOrder()).toEqual(["time", "a", "b"]);
  const between = ago(0);
  await settled(20);
  try {
    setVisible("hidden");
    await more("c", between);
    setVisible("visible");
    await settled();
  } finally { setVisible("visible"); }
  expect(inOrder()).toEqual(["time", "a", "b", "NEW", "c"]);
  const real = Date.now, then = ago(0);
  await settled(20);
  try {
    Date.now = () => real() + 11 * 60_000;
    entries = [...entries, { ...told("d", 0), at: new Date(real() + 10 * 60_000).toISOString() }];
    chats = [mate(PIP, "Pip", { fresh: 1, seenAt: then })];
    await event({ type: "chatpage.updated", bot: PIP });
    await shows("d");
    await settled(400);
    expect(inOrder().slice(-3)).toEqual(["c", "NEW", "d"]);
  } finally { Date.now = real; }
});

test("back at a phone's window, news that is read only after the connection is back still gets the New line", async () => {
  entries = [told("a", 9)];
  chats = [mate(PIP, "Pip", { seenAt: ago(5) })];
  await open();
  await shows("a");
  try {
    setVisible("hidden");
    await settled();
  } finally { setVisible("visible"); }
  entries = [...entries, told("b", 3)];
  chats = [mate(PIP, "Pip", { fresh: 1, seenAt: ago(5) })];
  await event({ type: "chatpage.updated", bot: PIP });
  await until(() => inOrder().includes("NEW"));
  expect(inOrder()).toEqual(["time", "a", "NEW", "b"]);
});

test("the main tile counts what needs the user as the list does, also what nobody here handed out", async () => {
  chats = [mate(PIP, "Pip"), mate(MOSS, "Moss")];
  all = [...["a", "b", "c", "d"].map((id) => ticket(id, "asks")), ticket("roses", "asks", { by: null }), ticket("hers", "asks", { by: MOSS })];
  await open();
  const rows = () => [...document.querySelectorAll<HTMLElement>(".chatp-mate")];
  await until(() => rows()[0]?.textContent!.includes("need you"));
  expect(rows()[0].textContent).toContain("5 need you");
  expect(rows()[1].textContent).toContain("Needs you");
});

test("the arrow to the newest message steps aside while a button of a ticket's row lies under it, and is back after", async () => {
  const watching: { el: Element; tell: (on: boolean) => void }[] = [];
  const before = globalThis.IntersectionObserver;
  Object.assign(globalThis, { IntersectionObserver: class {
    constructor(private cb: (l: object[]) => void, private o?: { rootMargin?: string }) {}
    observe(el: Element) { if (this.o?.rootMargin) watching.push({ el, tell: (isIntersecting) => this.cb([{ target: el, isIntersecting }]) }); }
    unobserve() {} disconnect() { for (let i = watching.length; i--;) if ((watching[i] as any).by === this) watching.splice(i, 1); }
  } });
  try {
    entries = [reply("r1", "Look.", { tickets: [named("Hours")] })];
    tickets = [ticket("Hours", "check")];
    await open();
    await until(() => button("Mark done: Hours"));
    const log = document.querySelector<HTMLElement>(".chat-log")!;
    Object.defineProperty(log, "scrollHeight", { value: 3000, configurable: true });
    Object.defineProperty(log, "clientHeight", { value: 500, configurable: true });
    log.scrollTop = 1000;
    log.dispatchEvent(new Event("scroll"));
    await until(() => button("Jump to the latest message"));
    await until(() => watching.some((w) => w.el === button("Mark done: Hours")));
    const aside = () => document.querySelector(".chat-jump")!.classList.contains("aside");
    const last = watching.findLast((w) => w.el === button("Mark done: Hours"))!;
    expect(aside()).toBe(false);
    last.tell(true);
    await until(aside);
    last.tell(false);
    await until(() => !aside());
  } finally { Object.assign(globalThis, { IntersectionObserver: before }); }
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
  expect(calls.filter((c) => !c.path.endsWith("/simplified")).at(-1)!.path).toContain("before=b-h2");
  button("Back to the newest").click();
  await until(() => box());
});

test("a found message is marked and stands above its answer, whose ticket has its row", async () => {
  await open();
  answers[`GET chats/${PIP}/search`] = () => Response.json({ hits: [{ uuid: "h1", at, kind: "user", text: "Rose boxes", before: "b-h1" }], more: false, next: null });
  tickets = [ticket("Roses", "check")];
  entries = [said("h1", "Rose boxes"), reply("h2", "Started it.", { tickets: [named("Roses")] }), said("h3", "Thanks"), { uuid: "h4", at, kind: "news", what: "ready", ...named("Roses"), text: "" }];
  button("Search older messages").click();
  await type(await until(() => document.querySelector<HTMLInputElement>("input[type=search]")), "rose");
  (await until(() => document.querySelector<HTMLElement>(".qc-row"))).click();
  await until(() => document.querySelector(".chatp-hit"));
  expect([...document.querySelectorAll(".chatp-hit")].map((e) => e.getAttribute("data-entry"))).toEqual(["h1"]);
  expect(document.activeElement!.getAttribute("data-entry")).toBe("h1");
  expect(page()).toContain("Started it.");
  // Named twice on this page: one row has its state and buttons, the other is a link.
  expect([...document.querySelectorAll(".chatp-chat .tk")].filter((e) => e.textContent!.includes("Ready to check"))).toHaveLength(1);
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

test("words he types himself are his, also when an earlier suggestion had the same words", async () => {
  entries = [reply("r2", 'Shall I order?\n<ckanban-replies>["Yes"]</ckanban-replies>')];
  await open();
  await hold(await until(() => document.querySelector<HTMLElement>(".quick-reply")));
  await until(() => box().value === "Yes");
  await enter();
  await until(() => sent("/messages").length === 1);
  entries = [...entries, said("u3", "Yes"), reply("r3", "Ordered. Shall I tell the baker too?")];
  await event({ type: "chat.updated", chat: live });
  await until(() => page().includes("tell the baker"));
  await type(box(), "Yes");
  await enter();
  await until(() => sent("/messages").length === 2);
  expect(sent("/messages")[1]).toEqual({ text: "Yes", typed: true });
});
test("the same after Edit was emptied and something else was written", async () => {
  entries = [reply("r2", 'Shall I order?\n<ckanban-replies>["Yes"]</ckanban-replies>')];
  await open();
  await hold(await until(() => document.querySelector<HTMLElement>(".quick-reply")));
  await until(() => box().value === "Yes");
  await type(box(), "");
  await type(box(), "No, wait");
  await enter();
  await until(() => sent("/messages").length === 1);
  entries = [...entries, said("u3", "No, wait"), reply("r3", "Fine. Shall I ask again tomorrow?")];
  await event({ type: "chat.updated", chat: live });
  await until(() => page().includes("ask again tomorrow"));
  await type(box(), "Yes");
  await enter();
  await until(() => sent("/messages").length === 2);
  expect(sent("/messages")[1]).toEqual({ text: "Yes", typed: true });
});

const READ = `GET chats/${PIP}`;
/** The chat as the server has it at this moment: what a read brings, however long it is on its way. */
const readNow = () => Response.json({ bot: PIP, home: "shop", chat: live, entries, older, tickets: {} });
/** A reply is being written, and ends as the server ends it: the live text goes, the saved copy is there, then it runs no more. */
async function endReply(text: string, uuid: string) {
  await event({ type: "chat.draft", text: "", final: text });
  entries = [...entries, reply(uuid, text)];
  live = { ...live, running: false };
  await event({ type: "chat.updated", chat: live });
}
for (const ms of [700, 6000]) test(`a finished answer never leaves the screen while a read takes ${ms} ms, and stands there once`, async () => {
  entries = [said("u1", "Which vase?")];
  live = { ...live, running: true };
  await open();
  await event({ type: "chat.draft", text: "The blue vase" });
  answers[READ] = async () => { const r = readNow(); await Bun.sleep(ms); return r; };
  await endReply("The blue vase fits.", "r1");
  const times = () => page().split("The blue vase fits.").length - 1;
  const seen = new Set<number>(), end = Date.now() + ms + 1500;
  while (Date.now() < end) { seen.add(times()); await Bun.sleep(20); }
  expect([...seen]).toEqual([1]);
  expect(document.querySelector("[data-entry=r1]")).not.toBeNull();
  expect(document.querySelector(".turn.live")).toBeNull();
}, 20_000);

test("short messages stay while it works, and fold into the steps line in the moment the answer is saved", async () => {
  entries = [said("u1", "Which vase?")];
  live = { ...live, running: true, reply: "one" };
  await open();
  await event({ type: "chat.draft", text: "I look at the vases." });
  await event({ type: "chat.draft", text: "", final: "I look at the vases." });
  // Long past the time after which a copy that is never saved would go.
  const real = Date.now, later = HANDOFF_RUNNING_MS + 5000;
  Date.now = () => real() + later;
  try {
    await settled(1200);
    expect(document.querySelector(".turn.live")?.textContent).toContain("I look at the vases.");
    await event({ type: "chat.draft", text: "", final: "The blue one." });
    entries = [...entries, reply("r1", "The blue one.", { steps: [{ id: "a", text: "Read: vases.csv" }], said: [{ at: 0, text: "I look at the vases." }] })];
    live = { ...live, running: false };
    await event({ type: "chat.updated", chat: live });
    await until(() => document.querySelector("[data-entry=r1]"));
    await settled();
    expect(document.querySelector(".turn.live")).toBeNull();
    expect(document.querySelector(".steps-line summary")!.textContent).toBe("Did 1 step · 1 message");
    expect([page().split("The blue one.").length, page().split("I look at the vases.").length]).toEqual([2, 2]);
  } finally { Date.now = real; }
});

test("without network a finished answer stays; once read it stands there once", async () => {
  entries = [said("u1", "Which vase?")];
  live = { ...live, running: true };
  await open();
  await event({ type: "chat.draft", text: "The blue vase" });
  answers[READ] = () => { throw new Error("offline"); };
  await endReply("The blue vase fits.", "r1");
  await settled(6500);
  expect(page()).toContain("The blue vase fits.");
  expect(page()).toContain("Couldn't refresh messages.");
  delete answers[READ];
  await until(() => document.querySelector("[data-entry=r1]"));
  await until(() => !document.querySelector(".turn.live"));
  expect(page().split("The blue vase fits.")).toHaveLength(2);
  expect(page()).not.toContain("Couldn't refresh messages.");
}, 20_000);

/** Every read waits until the test lets it go, in any order; it brings the chat as it was when it began. */
const heldReads = () => {
  const reads: (() => Promise<void>)[] = [];
  answers[READ] = () => { const r = readNow(); return new Promise<Response>((yes) => { reads.push(async () => { yes(r); await settled(); }); }); };
  return reads;
};
test("a read that began before the reply ended brings its messages, but not Stop or Thinking; one older than what is shown brings nothing", async () => {
  entries = [said("u1", "Go")];
  live = { ...live, running: true, reply: "one" };
  await open();
  await until(stopButton);
  const reads = heldReads();
  entries = [...entries, reply("r1", "Half of it.")];
  await event({ type: "chat.updated", chat: live });
  await until(() => reads.length === 1);
  live = { ...live, running: false };
  await event({ type: "chat.updated", chat: live });
  await until(() => reads.length > 1);
  await reads[0]();
  expect(page()).toContain("Half of it.");
  expect(stopButton()).toBeNull();
  expect(document.querySelector(".working")).toBeNull();
  // The newest is applied first: the ones that began before it count for nothing.
  entries = [...entries, reply("r2", "All of it.")];
  source.onopen?.();
  await event({ type: "chat.updated", chat: live });
  const before = reads.length;
  await until(() => reads.length > before);
  await reads.at(-1)!();
  expect(page()).toContain("All of it.");
  for (const r of reads.slice(1, -1)) await r();
  expect(page()).toContain("All of it.");
}, 15_000);

test("what the teammate does now stays over an older read, which still says that it runs", async () => {
  entries = [said("u1", "Go")];
  await open();
  const reads = heldReads();
  // The start was missed: only the read brings it.
  live = { ...live, running: true, reply: "one", activity: "Searching the web" };
  await event({ type: "chatpage.updated", bot: PIP });
  await until(() => reads.length === 1);
  await event({ type: "chat.activity", activity: "Running tests" });
  await reads[0]();
  expect(stopButton()).not.toBeNull();
  expect(document.querySelector(".working")!.textContent).toContain("Running the tests");
});

test("another teammate's chat takes nothing from a read that was on its way for the one before", async () => {
  chats.push(mate(MOSS, "Moss"));
  entries = [said("u1", "Hello Pip")];
  await open();
  const reads = heldReads();
  entries = [...entries, reply("r1", "Pip's own words")];
  await event({ type: "chat.updated", chat: live });
  await until(() => reads.length === 1);
  entries = [reply("m1", "Moss speaking")];
  others()[0].click();
  await until(() => page().includes("Moss speaking"));
  await reads[0]();
  expect(page()).not.toContain("Pip's own words");
  expect(page()).toContain("Moss speaking");
});

test("Thinking counts from now when one reply follows another without a pause", async () => {
  live = { ...live, running: true, reply: "one", updatedAt: new Date(Date.now() - 300_000).toISOString() };
  entries = [said("u1", "First"), said("u2", "Second", { queued: true })];
  await open();
  const time = () => document.querySelector(".working .live-meta")!.textContent;
  await until(() => document.querySelector(".working .live-meta"));
  await settled(1100);
  expect(time()).not.toBe("· 0s");
  live = { ...live, reply: "two" };
  await event({ type: "chat.updated", chat: live });
  expect(time()).toBe("· 0s");
  // More of the same reply changes nothing.
  await settled(1100);
  await event({ type: "chat.updated", chat: live });
  expect(time()).not.toBe("· 0s");
});

const strip = () => document.querySelector<HTMLElement>(".send-recovery");
test("of several unsent messages the others are named; Retry and Dismiss mean only the first, and nothing goes out by itself", async () => {
  answers[`POST chats/${PIP}/messages`] = () => { throw new Error("offline"); };
  await open();
  for (const [i, text] of ["Order flour", "Order eggs", "Order milk"].entries()) {
    await type(box(), text);
    await until(() => !button("Send").disabled);
    await enter();
    await until(() => sent("/messages").length === i + 1, 3000);
    if (!i) expect(strip()!.textContent).not.toContain("behind it");
  }
  await until(() => strip()?.textContent!.includes("2 more wait behind it: Order eggs"), 3000);
  expect(strip()!.querySelector("strong")!.textContent).toBe("Order flour");
  await again();
  await until(() => strip()?.textContent!.includes("2 more wait behind it: Order eggs"));
  const ids = sentIds();
  answers[`POST chats/${PIP}/messages`] = () => Response.json(live, { status: 202 });
  button("Retry failed message").click();
  await until(() => strip()!.querySelector("strong")!.textContent === "Order eggs");
  expect(strip()!.textContent).toContain("1 more waits behind it: Order milk");
  // The second tap of a double one was meant for the message before.
  button("Retry failed message").click();
  await settled(800);
  expect(sent("/messages")).toHaveLength(4);
  button("Retry failed message").click();
  await until(() => strip()!.querySelector("strong")!.textContent === "Order milk");
  expect(strip()!.textContent).not.toContain("behind it");
  button("Dismiss").click();
  await settled(800);
  expect(strip()!.querySelector("strong")!.textContent).toBe("Order milk");
  button("Dismiss").click();
  await until(() => !strip());
  await settled(50);
  expect(sentIds()).toEqual([...ids, ids[0], ids[1]]);
}, 15_000);

/** A drag as the browser tells it, on `on`: files from the computer, or dragged words without any. */
async function drag(kind: "dragover" | "dragleave" | "drop", on: Element, files: File[], to: Element | null = null) {
  const e = Object.assign(new Event(kind, { bubbles: true, cancelable: true }), { relatedTarget: to, dataTransfer: {
    files: kind === "drop" ? files : [], types: files.length ? ["Files"] : ["text/plain"], items: files.length ? files.map(() => ({ kind: "file" })) : [{ kind: "string" }] } });
  on.dispatchEvent(e);
  await settled();
  return e.defaultPrevented;
}
test("a file dropped anywhere in the chat goes into the message box, once; the box shows where it will go", async () => {
  entries = [said("u1", "Which vase?"), reply("r1", "The blue one.")];
  await open();
  const file = (n: number) => new File(["x"], `prices-${n}.pdf`, { type: "application/pdf" });
  const names = () => [...box().value.matchAll(/prices-\d/g)].map((m) => m[0]);
  const message = document.querySelector("[data-entry=r1]")!, edge = document.querySelector(".chatp .chat-composer")!;
  expect(await drag("dragover", message, [file(1)])).toBe(true);
  expect(box().className).toBe("drop-target");
  // From one message to the next, or off the field onto its edge: still over the chat.
  await drag("dragleave", message, [file(1)], edge);
  await drag("dragleave", box(), [file(1)], edge);
  expect(box().className).toBe("drop-target");
  await drag("dragleave", edge, [file(1)], document.querySelector(".chatp-row, .chatp-mate"));
  expect(box().className).toBe("");
  await drag("dragover", message, [file(1)]);
  expect(await drag("drop", message, [file(1)])).toBe(true);
  expect([names(), box().className]).toEqual([["prices-1"], ""]);
  await drag("drop", edge, [file(2)]);
  const chip = edge.querySelector(".file-card")!;
  await drag("drop", chip, [file(3)]);
  await drag("drop", box(), [file(4)]);
  expect(names()).toEqual(["prices-1", "prices-2", "prices-3", "prices-4"]);
  // Dragged words are the browser's own.
  expect([await drag("dragover", message, []), await drag("drop", message, []), box().className]).toEqual([false, false, ""]);
  expect(names()).toHaveLength(4);
});

const mossAsks = (id: string, more: object = {}) => ({ ...asksForm(id), who: MOSS, asksIn: MOSS, by: PIP, byAt: at, ...more });
test("a ticket another teammate works on: this chat says who asks, and its button opens that one's chat at the question", async () => {
  chats = [mate(PIP, "Pip"), mate(MOSS, "Moss", { fresh: 1 })];
  entries = [reply("r1", "Moss is on it.", { tickets: [named("Roses")] }), { ...newsOf("n1", "Roses"), what: "asking" }];
  tickets = [mossAsks("Roses")]; all = tickets;
  await open();
  const row = () => document.querySelector<HTMLElement>(".chatp-chat .tk[data-tk]")!;
  expect(row().textContent).toMatch(/Needs you.*Roses.*Moss has a question for you.*Open Moss's chat/);
  expect(document.querySelector(".chatp-chat .qcard")).toBeNull();
  expect(row().textContent).not.toContain("Which cover?");
  // Counted with the one who asks.
  const mates = [...document.querySelectorAll(".chatp-mate")].map((m) => m.textContent!);
  expect([/needs? you/i.test(mates[0]), mates[1].includes("Needs you")]).toEqual([false, true]);
  const into: Element[] = [];
  Element.prototype.scrollIntoView = function () { into.push(this); };
  entries = [newsOf("n2", "Roses")];
  button("Open Moss's chat").click();
  await until(() => document.querySelector(".chatp-chat")!.getAttribute("aria-label") === "Chat with Moss" && place.asks === undefined);
  expect(into).toEqual([row()]);
  expect(row().contains(document.activeElement)).toBe(true);
  expect(row().querySelector(".qcard")).toBeTruthy();
  expect(document.querySelector(".tk-from")!.textContent).toMatch(/^Pip gave me this ticket at \d\d:\d\d$/);
});

test("once it is answered, or when who asks has no chat here, the row sends the user nowhere", async () => {
  chats = [mate(PIP, "Pip"), mate(MOSS, "Moss")];
  entries = [newsOf("n1", "Roses"), newsOf("n2", "Ferns")];
  tickets = [mossAsks("Roses", { state: "working", answer: null, asksIn: null }), mossAsks("Ferns", { who: "gone", whoName: "Fern", asksIn: PIP })];
  await open();
  const [roses, ferns] = [...document.querySelectorAll<HTMLElement>(".chatp-chat .tk[data-tk]")];
  expect(roses.textContent).toContain("Working");
  expect(document.querySelector(".tk.elsewhere")).toBeNull();
  expect(ferns.querySelector(".qcard")).toBeTruthy();
  expect(ferns.textContent).toContain("Flower shop · Fern");
});

test("a chat opened at a question looks further back for it, a few pages at a time", async () => {
  chats = [mate(PIP, "Pip"), mate(MOSS, "Moss")];
  entries = [{ ...newsOf("n1", "Roses"), what: "asking" }];
  tickets = [mossAsks("Roses")];
  await open();
  Element.prototype.scrollIntoView = () => {};
  const view = (list: any[], before: string | null) => () => Response.json({ bot: MOSS, home: "shop", chat: null, entries: list, older: before, tickets: list.length > 1 ? { "shop/Roses": tickets[0] } : {} });
  let reads = 0;
  answers[`GET chats/${MOSS}`] = () => (reads++ ? view([said("u0", "Hello"), newsOf("n0", "Roses")], null) : view([said("u9", "Later")], "p1"))();
  button("Open Moss's chat").click();
  await until(() => document.querySelector(".chatp-chat .tk[data-tk]") && place.asks === undefined);
  expect(document.querySelector(".chatp-chat")!.getAttribute("aria-label")).toBe("Chat with Moss");
});

/** A chat that names a file; the board knows it, and its text is `text`. */
async function withFile(o: { phone?: boolean; width?: number } = {}) {
  entries = [said("q1", "Where are the rules?"), reply("r1", "They are in `/Users/sam/shop/rules.md`.")];
  const was = globalThis.fetch;
  globalThis.fetch = (async (path: string, init: RequestInit = {}) => {
    const url = new URL(path, location.href);
    if (url.pathname === "/api/mac-files/find") return Response.json({ found: { "/Users/sam/shop/rules.md": { root: "mac", rel: "rules.md", path: "/Users/sam/shop/rules.md", kind: "file", runs: false } } });
    if (url.pathname === "/api/mac-files/file") return Response.json(url.searchParams.get("edit") ? { text: "Be kind.\n", version: "v1" } : { path: "rules.md", dir: "/Users/sam/shop", root: "mac", size: 9, content: "Be kind.\n", binary: false, tooLarge: false, editable: true, locked: false, runs: false });
    return was(path as never, init);
  }) as unknown as typeof fetch;
  if (o.width) window.happyDOM.setInnerWidth(o.width);
  await open(o);
  await until(() => document.querySelector(".chat-log .path-chip"));
}
const openNamed = async () => { document.querySelector<HTMLElement>(".chat-log .path-chip")!.click(); await until(() => document.querySelector(".in-pane .output-body > :not(.muted)")); await settled(); };
const filePane = () => document.querySelector(".chatp .in-pane");
const editIt = async () => {
  button("Edit").click();
  await until(() => document.querySelector(".file-edit textarea"));
  await type(document.querySelector<HTMLTextAreaElement>(".file-edit textarea")!, "Be brief.\n");
};
const asksToDrop = () => document.querySelector("[role=alertdialog] h3")?.textContent ?? null;

test("a file named in the chat stands where the browser stands: each takes the other's place, and closing it brings the tickets back", async () => {
  await withFile();
  expect(document.querySelector(".chatp-web")).toBeNull();
  await openNamed();
  expect(filePane()!.textContent).toContain("Be kind.");
  // The teammates and the tickets are only out of the way, not gone.
  expect(document.querySelector(".chatp-mates")).not.toBeNull();
  expect(document.querySelector(".chatp-side")).not.toBeNull();
  const { openPage } = await import("../webview/openInApp");
  openPage("http://localhost:4173/menu");
  await until(() => document.querySelector(".chatp-web-box"));
  await until(() => !filePane());
  await openNamed();
  await until(() => !document.querySelector(".chatp-web-box"));
  button("Close").click();
  await until(() => !filePane());
  expect(document.querySelector(".chatp-web")).toBeNull();
});

for (const o of [{ phone: true }, { width: 900 }]) test(`${o.phone ? "on a phone" : "in a narrow window"} the file covers the chat, and its button leads back`, async () => {
  await withFile(o);
  await openNamed();
  button(o.phone ? "Back to the chat" : "Close").click();
  await until(() => !filePane());
  expect(box()).not.toBeNull();
});

test("text that isn't saved is asked about before the browser takes the file's place", async () => {
  await withFile();
  await openNamed();
  await editIt();
  expect(dirty).toBe(true);
  const { openPage } = await import("../webview/openInApp");
  openPage("http://localhost:4173/menu");
  await until(asksToDrop);
  expect(asksToDrop()).toBe("Discard changes?");
  document.querySelectorAll<HTMLButtonElement>("[role=alertdialog] button")[0].click();
  await until(() => !asksToDrop());
  expect(document.querySelector<HTMLTextAreaElement>(".file-edit textarea")!.value).toBe("Be brief.\n");
  expect(document.querySelector(".chatp-web-box")).toBeNull();
  openPage("http://localhost:4173/menu");
  await until(asksToDrop);
  [...document.querySelectorAll<HTMLButtonElement>("[role=alertdialog] button")].at(-1)!.click();
  await until(() => document.querySelector(".chatp-web-box"));
  expect(filePane()).toBeNull();
  expect(dirty).toBe(false);
});

test("phone shows the waiting pill until typing, then brings it back to open tickets", async () => {
  all = [ticket("Hours", "asks"), ticket("Menu", "working")];
  await open({ phone: true });
  const pill = () => document.querySelector<HTMLButtonElement>(".chat-jump .waiting-btn");
  expect(pill()?.textContent).toBe("1 needs you");
  box().focus(); await settled();
  expect(pill()).toBeNull();
  box().blur(); await settled();
  pill()!.click();
  await until(() => document.querySelector(".chatp-sheet .chatp-go"));
});

test("phone keeps All tickets reachable with only work in progress", async () => {
  all = [ticket("Menu", "working")];
  await open({ phone: true });
  expect(document.querySelector(".waiting-btn")).toBeNull();
  document.querySelector<HTMLButtonElement>(".chatp-back")!.click(); await settled();
  const row = document.querySelector<HTMLButtonElement>(".chatp-directory .chatp-tickets")!;
  expect(row.textContent).toContain("1 working");
  row.click();
  await until(() => document.querySelector(".chatp-sheet .chatp-go"));
});

test("the phone settings sheet has search, fresh start and teammate settings", async () => {
  chats.push(mate(MOSS, "Moss"));
  await open({ phone: true });
  button("Chat settings").click();
  await settled();
  const rows = document.querySelectorAll<HTMLButtonElement>(".modal .tp-ln");
  expect([...rows].map(r => r.querySelector(".tp-ln-t")?.textContent)).toEqual(["Search messages", "Start fresh", "Pip's settings"]);
  const row = rows[2];
  row.click();
  await until(() => opened.length);
  expect(opened).toEqual([PIP]);
});
