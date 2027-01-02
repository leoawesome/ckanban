// The list of all tickets, the phone's All tickets row and the undo of a row marked done, against a made-up server.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { settled, until as wait } from "../../lib/pageWait";

GlobalRegistrator.register({ url: "http://localhost:4000/#/east" });
afterAll(() => GlobalRegistrator.unregister());
/** A finger instead of a mouse. Said for the whole file: the page keeps its first answer's query. */
let finger = false;
const media = window.matchMedia.bind(window);
window.matchMedia = ((q: string) => (q.includes("pointer: coarse") ? { get matches() { return finger; }, addEventListener() {}, removeEventListener() {} } : media(q))) as typeof window.matchMedia;
Object.assign(globalThis, { EventSource: class { addEventListener() {} close() {} } });
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
const { createElement, useEffect, useState } = await import("react");
const { createRoot } = await import("react-dom/client");
const { TicketsSide } = await import("./TicketsSide");
const { TicketsLine, AllTicketsRow, NeedsPill } = await import("./TicketsLine");
const { TicketRows } = await import("./TicketRows");
const { useAllTickets } = await import("./useAllTickets");
const { LEAVE_MS, SETTLE_MS } = await import("../../hooks/useSafeClear");
const { FRAME_ATTR, FRAME_GO, FRAME_SEARCH } = await import("../../app/ticketFrame");
/** The page in the frame: what it is told, and what it says. */
type Told = { do: string; n: number; board?: string; id?: string; answer?: boolean };
const told: Told[] = [];
/** How the ticket stands here, for the buttons in its header: the last it was told. */
let around: Record<string, unknown> = {};
const inner = { postMessage: (m: { say: Told }) => { if (m.say.do === "around") around = m.say as never; else told.push(m.say); } };
Object.defineProperty(HTMLIFrameElement.prototype, "contentWindow", { configurable: true, get: () => inner });
const say = (what: object, source: unknown = inner) => window.dispatchEvent(new MessageEvent("message", { data: { ckanban: "ckanban-ticket", say: what }, origin: location.origin, source: source as Window }));
/** The ticket beside the chat is what shows, not the list. */
const beside = () => !!get(".chatp-ticket:not([data-off])");
const { Toaster } = await import("../../components/toast");
type ToastHost = import("../../components/toast").ToastHost;
type PageTicket = import("../../lib/api").PageTicket;

const get = (s: string) => document.querySelector<HTMLElement>(s);
const all = (s: string) => [...document.querySelectorAll<HTMLElement>(s)];
const row = (key: string) => get(`[data-ticket="${key}"]`);
const words = () => all(".chatp-group, .chatp-title").map((e) => e.textContent);
const press = (key: string) => document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
const t = (board: string, id: string, state: PageTicket["state"], title: string, ask: string | null = null) =>
  ({ board, boardName: board === "east" ? "Corner bakery" : "Flower shop", id, title, state, ask, who: "a".repeat(32), status: state === "done" ? "done" : "review", label: null, at: "2026-12-26T06:20:00.000Z", by: null }) as PageTicket;

let tickets: PageTicket[] = [];
let fail = false;
let saveFails = false;
/** Holds the save of a status until it is let go. */
let hold: Promise<void> | null = null;
const patches: { path: string; body: Record<string, unknown> }[] = [];
const snoozes: string[] = [];
const original = globalThis.fetch;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  fail = saveFails = false;
  hold = null;
  patches.length = told.length = snoozes.length = 0;
  // Two boards with the same ticket id.
  tickets = [t("east", "t_one", "asks", "Opening hours", "Until when?"), t("west", "t_one", "check", "Rose boxes", "Try this: Open the page."), t("east", "t_two", "check", "Gift wrap"),
    t("east", "t_run", "working", "Pickup times"), t("west", "t_old", "done", "Bigger sign"), t("east", "t_wait", "waiting", "Paused one")];
  globalThis.fetch = (async (path: string, init?: RequestInit) => {
    const url = new URL(path, location.href);
    if (url.pathname === "/api/chat-page/tickets") return fail ? Response.json({ error: "no" }, { status: 500 }) : Response.json({ tickets });
    const m = /^\/api\/profiles\/(\w+)\/tickets\/(\w+)$/.exec(url.pathname);
    if (m) {
      const hit = tickets.find((x) => x.board === m[1] && x.id === m[2])!;
      if (init?.method === "PATCH") {
        const body = JSON.parse(String(init.body));
        patches.push({ path: `${m[1]}/${m[2]}`, body });
        await hold;
        if (saveFails) return Response.json({ error: "A run started." }, { status: 409 });
        tickets = tickets.map((x) => (x === hit ? { ...x, status: body.status, state: body.status === "done" ? "done" as const : "check" as const } : x));
      }
      return Response.json({ id: m[2], title: hit.title, status: hit.status, order: 1, tags: [] });
    }
    const z = /^\/api\/profiles\/(\w+)\/tickets\/(\w+)\/snooze$/.exec(url.pathname);
    if (z) {
      const hit = tickets.find((x) => x.board === z[1] && x.id === z[2])!, on = init?.method === "POST";
      snoozes.push(`${on ? "on" : "off"} ${z[1]}/${z[2]} ${init?.body ?? ""}`.trim());
      await hold;
      if (saveFails) return Response.json({ error: "The board is busy." }, { status: 500 });
      const { hours = 24 } = on ? JSON.parse(String(init!.body)) : {};
      tickets = tickets.map((x) => (x !== hit ? x : on ? { ...x, state: "snoozed", ask: null, snoozedUntil: new Date(Date.now() + hours * 3600_000).toISOString() } : { ...x, state: "asks", snoozedUntil: undefined, ask: "What it asks now?" }));
      return Response.json({ id: z[2], title: hit.title, attention: on ? null : { kind: "questions", label: "Needs your answer", since: hit.at } });
    }
    return new Promise(() => {});
  }) as unknown as typeof fetch;
});
afterEach(() => {
  // Messages outlive the page they stood on.
  all('.toast [aria-label="Dismiss"]').forEach((b) => b.click());
  root.unmount();
  document.body.innerHTML = "";
  globalThis.fetch = original;
});
const opened: string[] = [];
let leaveSide = () => {};
/** A ticket opened from the chat, without a row. */
let openHere = (_: { board: string; id: string }) => {};
/** The side, until the page is left. */
function Side() {
  const [here, setHere] = useState(true);
  leaveSide = () => setHere(false);
  const tickets = useAllTickets();
  const [ticket, setTicket] = useState<{ board: string; id: string } | null>(null);
  openHere = setTicket;
  useEffect(() => { window.addEventListener("test:reload", tickets.reload); return () => window.removeEventListener("test:reload", tickets.reload); }, []);
  return createElement("div", null, here && createElement(TicketsSide, { all: tickets, ticket, onOpen: (x) => setTicket({ board: x.board, id: x.id }), onBack: () => setTicket(null) }), createElement(Toaster));
}
const loadedRow = () => get(".chatp-tickets small")?.textContent ? get(".chatp-tickets") : null;
function Line() {
  return createElement(TicketsLine, { phone: true, all: useAllTickets(), covered: false, children: [createElement(AllTicketsRow, { key: "row", close() {} }), createElement(NeedsPill, { key: "pill" })], onOpen: (x) => { opened.push(`${x.board}/${x.id}`); } });
}
const start = (what: () => ReturnType<typeof createElement>) => {
  opened.length = 0;
  root = createRoot(document.body.appendChild(document.createElement("div")));
  root.render(createElement(what));
};

test("the groups come in order, without a paused ticket or an empty group, and one id on two boards is two rows", async () => {
  start(Side);
  await wait(() => row("east/t_one"));
  expect(words()).toEqual(["Needs you 1", "Opening hours", "Ready to check 2", "Rose boxes", "Gift wrap", "Working 1", "Pickup times", "Done today 1"]);
  // The tile says the state; the row only where it is.
  expect(row("west/t_one")!.querySelector(".chatp-meta")!.textContent).toBe("Flower shop");
  expect(all(".chatp-act").map((b) => b.getAttribute("aria-label"))).toEqual(["Answer: Opening hours", "Mark done: Rose boxes", "Mark done: Gift wrap"]);
});

/** 5:05 tomorrow or the day after, so always ahead. */
const soon = () => { const d = new Date(Date.now() + 3600_000); d.setMinutes(5, 0, 0); if (d.getTime() < Date.now()) d.setHours(d.getHours() + 1); return d; };

test("a ticket that rests at a usage limit and goes on by itself stands at the end of Working, without a button or a count", async () => {
  const at = soon(), clock = `${at.getHours()}:05`;
  tickets = [{ ...t("east", "t_rest", "waiting", "Rose page"), rests: { until: at.toISOString(), auto: true } }, { ...t("west", "t_rest", "waiting", "Tulips"), rests: { until: null, auto: true } }, t("east", "t_run", "working", "Pickup times"),
    { ...t("east", "t_pick", "stuck", "Gift wrap"), label: "Limit hit", rests: { until: at.toISOString(), auto: false }, answer: { ticketId: "t_pick", id: "words:1", form: null, buttons: [{ do: "tryNow" }], words: false } }];
  start(Side);
  await wait(() => row("east/t_rest"));
  expect(words()).toEqual(["Needs you 1", "Gift wrap", "Working 1", "Pickup times", "Rose page", "Tulips"]);
  const ask = (key: string) => row(key)!.querySelector(".chatp-ask")!.textContent;
  expect([ask("east/t_rest"), ask("west/t_rest"), ask("east/t_pick")]).toEqual([`Paused until ${clock}, goes on by itself`, "Paused at a usage limit, goes on by itself", `Limit hit, over at ${clock}`]);
  expect(row("east/t_rest")!.closest(".chatp-row")!.querySelector(".chatp-act, .tk-answer")).toBeNull();
});

test("the row of a ready plan says what the plan says above its request; the list, and the row once it started, don't", async () => {
  const buttons = [{ do: "start" as const }];
  const plan: PageTicket = { ...t("east", "t_plan", "asks", "Booking page", "Press Start work when you want me to begin."), status: "planning", said: { text: "I'll build it myself. It can't take real bookings yet.", ask: null }, answer: { ticketId: "t_plan", id: "words:1", form: null, buttons } };
  tickets = [plan];
  const list = [{ key: "east/t_plan", board: "east", id: "t_plan", title: "Booking page" }];
  let show = (_: PageTicket, _open = false) => {};
  function Rows() {
    const [{ now, open }, setNow] = useState({ now: plan, open: false });
    show = (now, open = false) => setNow({ now, open });
    return createElement("div", null, createElement(TicketRows, { chat: { bot: "p" }, list, tickets: { "east/t_plan": now }, place: () => "now", current: open ? "east/t_plan" : null, onOpen: () => {} }), createElement(TicketsSide, { all: useAllTickets(), ticket: null, onOpen: () => {}, onBack: () => {} }));
  }
  start(Rows);
  await wait(() => get(".tk") && row("east/t_plan"));
  const lines = () => all(".tk-words > .tk-title, .tk-words > .tk-ask").map((e) => e.textContent);
  expect(lines()).toEqual(["Booking page", "I'll build it myself. It can't take real bookings yet.", "Press Start work when you want me to begin."]);
  expect(all("button").some((b) => b.textContent === "Start work" && b.closest(".tk"))).toBe(true);
  expect(row("east/t_plan")!.closest(".chatp-row")!.textContent).not.toContain("real bookings");
  // With the ticket open beside the chat the words stay, only the button is there. Words above a form that stands there too stay away, as before.
  show(plan, true);
  await wait(() => !get(".tk-answer"));
  expect(lines()).toHaveLength(3);
  show({ ...plan, status: "review", answer: { ticketId: "t_plan", id: "f1", form: { key: "f1", questions: [] }, buttons: [] } }, true);
  await wait(() => lines().length === 2);
  show({ ...plan, state: "working", status: "ready", said: null, answer: null });
  await wait(() => lines().length === 1);
});

test("with nothing but paused tickets the phone's All tickets row still opens the list, and counts none", async () => {
  tickets = [{ ...t("east", "t_rest", "waiting", "Rose page"), rests: { until: null, auto: true } }];
  start(Line);
  const line = await wait(loadedRow);
  expect(line.textContent).toBe("All tickets Paused");
  line.click();
  await wait(() => row("east/t_rest"));
  expect(words()).toEqual(["Working", "Rose page"]);
});

test("a stuck ticket says so in the tile of those that need the user", async () => {
  tickets = [t("east", "t_bad", "stuck", "Card payments", "No login.")];
  start(Side);
  await wait(() => row("east/t_bad"));
  expect([words()[0], row("east/t_bad")!.querySelector(".chatp-meta")!.textContent]).toEqual(["Needs you 1", "Stuck · Corner bakery"]);
});

/** An hour off: back in 1h. */
const nap = (board: string, id: string, title: string, hours = 1): PageTicket => ({ ...t(board, id, "snoozed", title), snoozedUntil: new Date(Date.now() + hours * 3600_000 + 5000).toISOString() });
const clock = (title: string) => get(`[aria-label="Snooze: ${title}"]`);
const button = (label: string) => all("button").find((b) => b.getAttribute("aria-label") === label || b.textContent === label);
const undo = () => wait(() => all(".toast button").find((b) => b.textContent?.startsWith("Undo")));
const items = () => all("[role=menuitem]").map((b) => b.textContent);

test("a row that waits has a clock with the Inbox's five choices; one leaves at once, and Undo brings it back as it was", async () => {
  start(Side);
  await wait(() => row("east/t_one"));
  // Only what waits for the user.
  expect(all(".row-snooze").map((b) => b.getAttribute("aria-label"))).toEqual(["Snooze: Opening hours", "Snooze: Rose boxes", "Snooze: Gift wrap"]);
  clock("Opening hours")!.click();
  await wait(() => items().length);
  expect(items()).toEqual(["Snooze for an hour", expect.stringMatching(/^Snooze until (tomorrow 9:00|9:00 today)$/), "Snooze for a day", "Snooze for a week", "Snooze until I unsnooze"]);
  let go = () => {};
  hold = new Promise((r) => { go = r; });
  button("Snooze for an hour")!.click();
  // Before the board has answered.
  await wait(() => !words().includes("Needs you 1"));
  expect(words()).toEqual(["Ready to check 2", "Rose boxes", "Gift wrap", "Working 1", "Pickup times", "Snoozed 1", "Done today 1"]);
  go();
  const back = await undo();
  expect(snoozes).toEqual(['on east/t_one {"hours":1}']);
  expect(get(".toast")!.textContent).toContain("Snoozed for an hour: Opening hours");
  hold = new Promise((r) => { go = r; });
  back.click();
  await wait(() => words()[0] === "Needs you 1");
  expect([row("east/t_one")!.querySelector(".chatp-ask")!.textContent, words().some((w) => w!.startsWith("Snoozed"))]).toEqual(["Until when?", false]);
  go();
  await wait(() => snoozes.length === 2);
  expect(snoozes[1]).toBe("off east/t_one");
});

test("a snooze or an unsnooze the board didn't save puts the row back and says so", async () => {
  tickets = [t("east", "t_one", "asks", "Opening hours", "Until when?"), nap("west", "t_nap", "Rose boxes")];
  saveFails = true;
  start(Side);
  (await wait(() => row("east/t_one"))).focus();
  press("s");
  await wait(() => snoozes.length && words()[0] === "Needs you 1" && get(".toast"));
  expect(snoozes).toEqual(["on east/t_one {}"]);
  expect(get(".toast")!.textContent).toContain("Couldn't snooze Opening hours: The board is busy.");
  get(".chatp-fold")!.click();
  await settled(LEAVE_MS + SETTLE_MS);
  button("Unsnooze: Rose boxes")!.click();
  await wait(() => snoozes.length === 2 && all(".toast").some((x) => x.textContent!.includes("Couldn't unsnooze Rose boxes")));
  await wait(() => row("west/t_nap") && words().includes("Snoozed 1"));
});

test("Snoozed stands above Done today, folded, the soonest back first; its rows say when, open the ticket, and Unsnooze brings one back", async () => {
  tickets = [nap("west", "t_long", "Rose boxes", 5), nap("east", "t_soon", "Gift wrap"), { ...nap("east", "t_never", "Bigger sign"), snoozedUntil: "9999-12-31T23:59:59.000Z" }, t("west", "t_old", "done", "Tulips")];
  start(Side);
  const fold = await wait(() => get(".chatp-fold"));
  expect([words(), fold.getAttribute("aria-expanded")]).toEqual([["Snoozed 3", "Done today 1"], "false"]);
  fold.click();
  await wait(() => row("east/t_soon"));
  expect(words()).toEqual(["Snoozed 3", "Gift wrap", "Rose boxes", "Bigger sign", "Done today 1"]);
  expect(all(".chatp-meta").map((m) => m.textContent)).toEqual(["Corner bakery · back in 1h", "Flower shop · back in 5h", "Corner bakery · until you unsnooze"]);
  expect(get(".row-snooze")).toBeNull();
  button("Unsnooze: Gift wrap")!.click();
  await wait(() => words()[0] === "Needs you 1" && row("east/t_soon")!.querySelector(".chatp-ask")?.textContent === "What it asks now?");
  expect(snoozes).toEqual(["off east/t_soon"]);
  await settled(SETTLE_MS);
  row("west/t_long")!.click();
  await wait(beside);
});

test("the keyboard goes through the clock's menu, Esc gives it back to the clock, and the list's own keys rest meanwhile", async () => {
  start(Side);
  const at = await wait(() => clock("Rose boxes"));
  at.focus();
  at.click();
  await wait(() => document.activeElement?.textContent === "Snooze for an hour");
  press("ArrowUp");
  expect(document.activeElement!.textContent).toBe("Snooze until I unsnooze");
  press("ArrowDown");
  press("ArrowDown");
  press("d");
  expect([document.activeElement!.textContent!.startsWith("Snooze until"), patches]).toEqual([true, []]);
  press("Escape");
  await wait(() => !items().length);
  expect(document.activeElement).toBe(at);
});

test("the list is read again when the first snooze is over", async () => {
  tickets = [{ ...nap("east", "t_nap", "Gift wrap"), snoozedUntil: new Date(Date.now() + 200).toISOString() }];
  start(Side);
  await wait(() => words()[0] === "Snoozed 1");
  tickets = [t("east", "t_nap", "check", "Gift wrap", "Try this: Wrap one.")];
  await wait(() => words()[0] === "Ready to check 1");
});

test("on a touch screen a swipe left snoozes for a day; a short one, or one to the right, doesn't", async () => {
  finger = true;
  try {
    start(Side);
    await wait(() => get(".swipe-row"));
    const swipe = (key: string, dx: number) => {
      const face = row(key)!.closest<HTMLElement>(".swipe-row")!;
      face.setPointerCapture = () => {};
      const at = (type: string, x: number) => face.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 1, pointerType: "touch", clientX: x, clientY: 10 }));
      at("pointerdown", 200);
      at("pointermove", 200 + dx / 2);
      at("pointermove", 200 + dx);
      at("pointerup", 200 + dx);
    };
    // One at work has nothing to put off.
    expect(row("east/t_run")!.closest(".swipe-row")).toBeNull();
    swipe("east/t_one", 180);
    swipe("east/t_one", -60);
    await settled(250);
    expect([snoozes, patches]).toEqual([[], []]);
    swipe("east/t_one", -180);
    await wait(() => words().includes("Snoozed 1"));
    expect(snoozes).toEqual(["on east/t_one {}"]);
    expect((await wait(() => get(".toast"))).textContent).toContain("Snoozed for a day: Opening hours");
  } finally { finger = false; }
});

test("with nothing but snoozed tickets the phone's All tickets row still opens the list; one more that waits is what it says", async () => {
  window.happyDOM.setInnerWidth(390);
  try {
    tickets = [nap("east", "t_nap", "Rose page"), nap("west", "t_nap", "Tulips")];
    start(Line);
    const line = await wait(loadedRow);
    expect(line.textContent).toBe("All tickets 2 snoozed");
    line.click();
    (await wait(() => get(".chatp-fold"))).click();
    await wait(() => row("east/t_nap"));
  } finally { window.happyDOM.setInnerWidth(1280); }
});

/** It comes back by itself in `hours`. */
const checks = (board: string, id: string, title: string, hours: number): PageTicket => ({ ...t(board, id, "waiting", title), status: "planning", followUp: { dueAt: new Date(Date.now() + hours * 3600_000).toISOString() } });

test("Waiting stands between Working and Snoozed, folded, the soonest check first; its rows say when and only open the ticket", async () => {
  tickets = [t("east", "t_run", "working", "Pickup times"), checks("west", "t_long", "Rose boxes", 5), checks("east", "t_soon", "Gift wrap", 2), nap("east", "t_nap", "Bigger sign"),
    { ...checks("east", "t_rest", "Paused one", 1), rests: { until: null, auto: true } }, t("east", "t_idle", "waiting", "Nothing set")];
  start(Side);
  const fold = await wait(() => get(".is-waiting .chatp-fold"));
  expect([words(), fold.getAttribute("aria-expanded")]).toEqual([["Working 1", "Pickup times", "Paused one", "Waiting 2", "Snoozed 1"], "false"]);
  fold.focus();
  press("ArrowDown");
  expect(document.activeElement!.textContent).toBe("Snoozed 1");
  fold.click();
  await wait(() => row("east/t_soon"));
  expect(words()).toEqual(["Working 1", "Pickup times", "Paused one", "Waiting 2", "Gift wrap", "Rose boxes", "Snoozed 1"]);
  expect(all(".is-waiting .chatp-meta").map((m) => m.textContent)).toEqual(["Corner bakery · follows up in 2 hours", "Flower shop · follows up in 5 hours"]);
  expect(all(".is-waiting ul button").length).toBe(2);
  row("east/t_soon")!.focus();
  press("s");
  press("d");
  expect([snoozes, patches]).toEqual([[], []]);
  row("east/t_soon")!.click();
  await wait(beside);
});

test("with nothing but waiting tickets the phone's All tickets row still opens the list", async () => {
  tickets = [checks("east", "t_soon", "Gift wrap", 2)];
  start(Line);
  const line = await wait(loadedRow);
  expect(line.textContent).toBe("All tickets 1 waiting");
  line.click();
  expect((await wait(() => get(".chatp-fold"))).textContent).toBe("Waiting 1");
});

test("in the chat a ticket that waits for its check says when, without Start work or an answer box", async () => {
  const list = [{ key: "east/t_soon", board: "east", id: "t_soon", title: "Gift wrap" }];
  start(() => createElement(TicketRows, { chat: { bot: "p" }, list, tickets: { "east/t_soon": checks("east", "t_soon", "Gift wrap", 2) }, place: () => "now", current: null, onOpen: () => {} }));
  const line = await wait(() => get(".tk"));
  expect([line.querySelector(".tk-state")!.textContent, line.querySelector(".tk-words")!.textContent, line.className, all("button").length]).toEqual(["Waiting · follows up in 2 hours", "Gift wrapCorner bakery", "tk full", 1]);
});

test("in the chat a snoozed ticket is one line with its end, without its question", async () => {
  const list = [{ key: "east/t_nap", board: "east", id: "t_nap", title: "Rose page" }];
  start(() => createElement(TicketRows, { chat: { bot: "p" }, list, tickets: { "east/t_nap": nap("east", "t_nap", "Rose page") }, place: () => "now", current: null, onOpen: () => {} }));
  const line = await wait(() => get(".tk"));
  expect([line.querySelector(".tk-state")!.textContent, line.querySelector(".tk-words")!.textContent, line.className, all("button").length]).toEqual(["Snoozed · back in 1h", "Rose pageCorner bakery", "tk", 1]);
});

test("nothing at all has a line, and a failed first read can be asked again", async () => {
  tickets = [];
  fail = true;
  start(Side);
  const again = await wait(() => all("button").find((b) => b.textContent?.includes("Retry")));
  fail = false;
  again.click();
  await wait(() => get(".chatp-none"));
});

test("Mark done moves only that board's row, at once, and Undo brings it back", async () => {
  start(Side);
  await wait(() => row("west/t_one"));
  let go = () => {};
  hold = new Promise((r) => { go = r; });
  all(".chatp-act").find((b) => b.getAttribute("aria-label") === "Mark done: Rose boxes")!.click();
  // Before the board has answered.
  await wait(() => words().includes("Done today 2"));
  expect(words()).toContain("Ready to check 1");
  expect(row("east/t_one")).not.toBeNull();
  await wait(() => patches.length);
  expect(patches[0]).toEqual({ path: "west/t_one", body: { status: "done", sawStatus: "review" } });
  go();
  const undo = await wait(() => all(".toast button").find((b) => b.textContent?.startsWith("Undo")));
  undo.click();
  await wait(() => words().includes("Ready to check 2"));
  expect(patches[1]).toEqual({ path: "west/t_one", body: { status: "review", order: 1 } });
});

test("a Mark done the board refuses puts the row back", async () => {
  saveFails = true;
  start(Side);
  await wait(() => row("east/t_two"));
  all(".chatp-act").find((b) => b.getAttribute("aria-label") === "Mark done: Gift wrap")!.click();
  await wait(() => patches.length && words().includes("Ready to check 2"));
  expect(get(".toast")!.textContent).toContain("Gift wrap");
});

test("arrow keys go through the rows, d marks one done and the keyboard moves to the next", async () => {
  start(Side);
  const first = await wait(() => row("east/t_one"));
  first.focus();
  press("d");
  press("ArrowDown");
  expect(document.activeElement).toBe(row("west/t_one"));
  press("d");
  await wait(() => patches.length && document.activeElement === row("east/t_two"));
  expect(patches.map((p) => p.path)).toEqual(["west/t_one"]);
  // Done today is a stop too: folded until it is opened.
  press("End");
  const fold = get(".chatp-fold")!;
  expect([document.activeElement === fold, fold.getAttribute("aria-expanded"), row("west/t_old")]).toEqual([true, "false", null]);
  fold.click();
  await wait(() => row("west/t_old"));
  press("End");
  expect((document.activeElement as HTMLElement).closest("section")).toBe(fold.closest("section"));
  expect(document.activeElement!.className).toBe("chatp-go");
});

test("a long group draws 30 rows, then 30 more", async () => {
  tickets = Array.from({ length: 70 }, (_, i) => t("east", `t_${i}`, "check", `Cake ${i}`));
  start(Side);
  await wait(() => row("east/t_0"));
  expect(all(".chatp-go").length).toBe(30);
  get(".show-more-row")!.click();
  await wait(() => all(".chatp-go").length === 60);
});

test("the phone's All tickets row counts what matters, opens the sheet, and a ticket opens after the sheet closed", async () => {
  window.happyDOM.setInnerWidth(390);
  try {
    start(Line);
    const line = await wait(loadedRow);
    expect(line.textContent).toBe("All tickets 1 needs you, 2 to check, 1 working");
    line.click();
    (await wait(() => row("west/t_one"))).click();
    await wait(() => opened.length);
    expect([opened, get(".modal")]).toEqual([["west/t_one"], null]);
  } finally {
    window.happyDOM.setInnerWidth(1280);
  }
});

test("the phone's waiting pill hides when only finished tickets are left", async () => {
  tickets = [t("west", "t_old", "done", "Bigger sign")];
  start(Line);
  await settled(50);
  expect(get(".waiting-btn")).toBeNull();
  expect(get(".chatp-tickets")!.textContent!.trim()).toBe("All tickets");
});

test("a row opens the ticket in the frame, the next one goes to the same frame, and an old answer changes nothing", async () => {
  start(Side);
  (await wait(() => row("east/t_one"))).click();
  const frame = await wait(() => get(`iframe[${FRAME_ATTR}]`));
  expect(frame.getAttribute("src")).toBe("/#/east/t_one");
  expect(get(".chatp-frame")!.getAttribute("aria-busy")).toBe("true");
  say({ do: "shows", board: "east", id: "t_one", title: "Opening hours", n: 0, first: true });
  await wait(() => frame.title === "Ticket: Opening hours" && !get(".chatp-frame-wait"));
  expect(told).toEqual([]);
  all(".chatp-bar button")[0].click();
  await wait(() => !beside());
  expect(document.activeElement).toBe(row("east/t_one"));
  row("west/t_one")!.click();
  await wait(() => told.length === 2);
  expect(told).toEqual([{ do: "close", n: 1 }, { do: "open", n: 2, board: "west", id: "t_one" }]);
  // The answer to the close comes after the next ticket was asked for.
  say({ do: "closed", n: 1 });
  say({ do: "closed", n: 2 }, window);
  await settled(30);
  expect([beside(), get("iframe") === frame]).toEqual([true, true]);
  say({ do: "shows", board: "west", id: "t_one", title: "Rose boxes", n: 2 });
  say({ do: "closed", n: 2 });
  await wait(() => !beside());
});

test("full screen is the same ticket in the same frame, also with unsaved edits; the button, Esc and Back make it small again", async () => {
  start(Side);
  (await wait(() => row("east/t_one"))).click();
  const frame = await wait(() => get("iframe"));
  say({ do: "shows", board: "east", id: "t_one", title: "Opening hours", n: 0, first: true });
  say({ do: "dirty", dirty: true, n: 0 });
  await settled(30);
  const full = () => all(".chatp-bar button")[1];
  const big = () => !!get(".chatp-ticket[data-full]");
  full().click();
  await wait(big);
  // Nothing was asked of the ticket, closed or opened.
  expect([told, opened, beside(), get("iframe") === frame, full().getAttribute("aria-label")]).toEqual([[], [], true, true, "Back beside the chat"]);
  full().click();
  await wait(() => !big());
  full().click();
  await wait(big);
  full().focus();
  press("Escape");
  await wait(() => !big());
  full().click();
  await wait(big);
  // Esc inside the ticket: the frame tells it.
  say({ do: "small", n: 0 });
  await wait(() => !big());
  expect([beside(), told, get("iframe") === frame]).toEqual([true, [], true]);
});

test("the ticket's header has the bar's two buttons once it is there; the bar is back while the next one loads and over a file", async () => {
  start(Side);
  (await wait(() => row("east/t_one"))).click();
  await wait(() => get("iframe"));
  // It loads, or never comes: back to the list and full screen are here.
  expect(all(".chatp-bar button").map((b) => b.textContent!.trim() || b.getAttribute("aria-label"))).toEqual(["All tickets", "Full screen"]);
  say({ do: "shows", board: "east", id: "t_one", title: "Opening hours", n: 0, first: true });
  await wait(() => around.back);
  expect(around).toEqual({ do: "around", back: "All tickets", full: false, only: false, bar: false });
  say({ do: "head", on: true, n: 0 });
  await wait(() => !get(".chatp-bar"));
  say({ do: "full", n: 0 });
  await wait(() => get(".chatp-ticket[data-full]") && around.full);
  expect(around).toMatchObject({ back: "Chat", full: true });
  say({ do: "over", what: "file", n: 0 });
  await wait(() => get(".chatp-bar.over-file"));
  expect([all(".chatp-bar button").map((b) => b.getAttribute("aria-label")), around.bar]).toEqual([["Back beside the chat"], true]);
  say({ do: "over", what: null, n: 0 });
  await wait(() => !get(".chatp-bar") && !around.bar);
  // ‹ first makes it small, then goes to the list.
  say({ do: "back", n: 0 });
  await wait(() => !get(".chatp-ticket[data-full]"));
  expect(beside()).toBe(true);
  say({ do: "head", on: false, n: 0 });
  await wait(() => get(".chatp-bar"));
  say({ do: "head", on: true, n: 0 });
  say({ do: "dirty", dirty: true, n: 0 });
  say({ do: "back", n: 0 });
  await wait(() => told.length);
  // Unsaved edits: the ticket asks first.
  expect([told, beside()]).toEqual([[{ do: "close", n: 1 }], true]);
  say({ do: "dirty", dirty: false, n: 1 });
  say({ do: "back", n: 1 });
  await wait(() => !beside());
  expect(document.activeElement).toBe(row("east/t_one"));
});

test("on a phone on its side a ticket opens over the whole window, and one step back closes it", async () => {
  const { innerWidth: width, innerHeight: height } = window;
  const view = (w: number, h: number) => (window as unknown as { happyDOM: { setViewport(v: object): void } }).happyDOM.setViewport({ width: w, height: h });
  const big = () => !!get(".chatp-ticket[data-full]");
  const open = async () => { (await wait(() => row("east/t_one"))).click(); await wait(beside); await settled(30); };
  view(844, 390);
  try {
    start(Side);
    await open();
    say({ do: "shows", board: "east", id: "t_one", title: "Opening hours", n: 0, first: true });
    // There is no smaller place for it, so no button for one.
    expect([big(), all(".chatp-bar button").map((b) => b.textContent!.trim())]).toEqual([true, ["Chat"]]);
    // A file over it closes first; the ticket stays large.
    say({ do: "over", what: "file", n: 0 });
    await wait(() => get(".chatp-ticket[data-over]"));
    say({ do: "over", what: null, n: 0 });
    await wait(() => !get(".chatp-ticket[data-over]"));
    expect([big(), beside()]).toEqual([true, true]);
    all(".chatp-bar button")[0].click();
    await wait(() => !beside());
    await open();
    say({ do: "small", n: told.at(-1)!.n });
    await wait(() => !beside());
    // A tablet's keyboard makes the window low too: a ticket that is open stays where it is.
    view(1024, 768);
    await open();
    expect(big()).toBe(false);
    view(1024, 400);
    await settled(30);
    expect([big(), beside()]).toEqual([false, true]);
  } finally { view(width, height); }
});

test("with unsaved edits the ticket is asked first, and stays until it says closed", async () => {
  start(Side);
  (await wait(() => row("east/t_one"))).click();
  await wait(() => beside());
  say({ do: "shows", board: "east", id: "t_one", title: "Opening hours", n: 0, first: true });
  say({ do: "dirty", dirty: true, n: 0 });
  await settled(30);
  all(".chatp-bar button")[0].click();
  await wait(() => told.length);
  await settled(30);
  expect([told, beside()]).toEqual([[{ do: "close", n: 1 }], true]);
  say({ do: "dirty", dirty: false, n: 1 });
  say({ do: "closed", n: 1 });
  await wait(() => !beside());
});

/** Reads the list again, as an event of the board does (a mark done elsewhere, an answer that went in). */
const again = async (list: PageTicket[]) => { tickets = list; window.dispatchEvent(new Event("test:reload")); await settled(30); };
/** What was scrolled into view. */
const watchScrolls = () => {
  const real = Element.prototype.scrollIntoView, seen: (string | undefined)[] = [];
  Element.prototype.scrollIntoView = function (this: HTMLElement) { seen.push(this.dataset?.ticket); };
  return { seen, stop: () => { Element.prototype.scrollIntoView = real; } };
};
const three = () => [t("east", "t_one", "asks", "Opening hours", "Until when?"), t("west", "t_one", "asks", "Rose boxes", "Which red?"), t("east", "t_two", "asks", "Gift wrap", "Ribbon?"), t("east", "t_run", "working", "Pickup times")];
const working = (key: string) => tickets.map((x) => (`${x.board}/${x.id}` === key ? { ...x, state: "working" as const, ask: null } : x));
const toList = () => all(".chatp-bar button")[0].click();

test("after an answer the list stays where it was, and the keyboard is on the next waiting row", async () => {
  tickets = three();
  start(Side);
  (await wait(() => row("west/t_one"))).click();
  await wait(beside);
  say({ do: "shows", board: "west", id: "t_one", title: "Rose boxes", n: 0, first: true });
  const scrolls = watchScrolls();
  try {
    await again(working("west/t_one"));
    await wait(() => row("west/t_one")!.closest(".is-working"));
    toList();
    await wait(() => !beside());
    expect([scrolls.seen, (document.activeElement as HTMLElement).dataset.ticket]).toEqual([[], "east/t_two"]);
    // The last one that waited: the row at its place now, in the next tile.
    row("east/t_two")!.click();
    await wait(beside);
    await again(working("east/t_two"));
    toList();
    await wait(() => !beside());
    expect([scrolls.seen, (document.activeElement as HTMLElement).closest("section")!.className]).toEqual([[], "chatp-tile is-working"]);
  } finally { scrolls.stop(); }
});

test("back before the list knows of the answer: once the row has moved, the keyboard is on the one in its place", async () => {
  tickets = three();
  start(Side);
  (await wait(() => row("west/t_one"))).click();
  await wait(beside);
  toList();
  await wait(() => !beside());
  expect((document.activeElement as HTMLElement).dataset.ticket).toBe("west/t_one");
  await again(working("west/t_one"));
  await wait(() => row("west/t_one")!.closest(".is-working"));
  expect((document.activeElement as HTMLElement).dataset?.ticket).toBe("east/t_two");
  // The keyboard went elsewhere meanwhile: it stays there.
  const other = document.body.appendChild(document.createElement("input"));
  other.focus();
  await again(working("east/t_two"));
  expect(document.activeElement).toBe(other);
});

test("a ticket that didn't move gets the keyboard and is in sight, also when others above it left", async () => {
  tickets = three();
  start(Side);
  (await wait(() => row("east/t_two"))).click();
  await wait(beside);
  const scrolls = watchScrolls();
  try {
    await again(working("east/t_one"));
    toList();
    await wait(() => !beside());
    expect([scrolls.seen, (document.activeElement as HTMLElement).dataset.ticket]).toEqual([["east/t_two"], "east/t_two"]);
  } finally { scrolls.stop(); }
});

test("a ticket opened from the chat that moved meanwhile doesn't scroll the list; one that left it neither", async () => {
  tickets = three();
  start(Side);
  await wait(() => row("east/t_one"));
  const scrolls = watchScrolls();
  try {
    openHere({ board: "east", id: "t_one" });
    await wait(beside);
    await again(working("east/t_one"));
    toList();
    await wait(() => !beside());
    expect([scrolls.seen, (document.activeElement as HTMLElement).dataset.ticket]).toEqual([[], "west/t_one"]);
    openHere({ board: "east", id: "t_run" });
    await wait(beside);
    await again(tickets.filter((x) => x.state === "asks"));
    toList();
    await wait(() => !beside());
    expect([scrolls.seen, document.activeElement!.className]).toEqual([[], "chatp-all"]);
  } finally { scrolls.stop(); }
});

test("a page the ticket leads to goes to the board around it", async () => {
  const went: unknown[] = [];
  const on = (e: Event) => { went.push((e as CustomEvent).detail); };
  window.addEventListener(FRAME_GO, on);
  start(Side);
  (await wait(() => row("east/t_one"))).click();
  await wait(() => get("iframe"));
  say({ do: "go", go: { page: "memory" }, n: 0 });
  say({ do: "go", go: { page: "team" }, n: 0 }, window);
  window.removeEventListener(FRAME_GO, on);
  expect(went).toEqual([{ page: "memory" }]);
});

test("the ticket asks for the search: the page is told, and full screen stays", async () => {
  let asked = 0;
  const on = () => { asked++; };
  window.addEventListener(FRAME_SEARCH, on);
  start(Side);
  (await wait(() => row("east/t_one"))).click();
  await wait(() => get("iframe"));
  say({ do: "shows", board: "east", id: "t_one", title: "Opening hours", n: 0, first: true });
  get("[aria-label='Full screen']")!.click();
  await wait(() => get("[data-full]"));
  say({ do: "search", n: 0 });
  say({ do: "search", n: 0 }, window);
  await settled();
  window.removeEventListener(FRAME_SEARCH, on);
  expect([asked, !!get("[data-full]")]).toEqual([1, true]);
});

test("a message of the ticket shows on this page, also behind the list, and goes with the frame", async () => {
  start(Side);
  (await wait(() => row("west/t_one"))).click();
  const frame = (await wait(() => get("iframe"))) as HTMLElement & { toasts: ToastHost };
  let undone = 0;
  say({ do: "shows", board: "west", id: "t_one", title: "Rose boxes", n: 0, first: true });
  frame.toasts.toast("Deleted: Rose boxes", { action: { label: "Undo", run: () => { undone++; } } });
  say({ do: "closed", n: 0 });
  await wait(() => !beside());
  const message = (words: string) => all(".toast:not(.leaving)").find((t) => t.querySelector(".toast-text")?.textContent === words);
  (await wait(() => message("Deleted: Rose boxes"))).querySelector<HTMLElement>(".toast-action")!.click();
  expect(undone).toBe(1);
  frame.toasts.toast("Deleted again", { action: { label: "Undo", run: () => { undone++; } } });
  await wait(() => message("Deleted again"));
  leaveSide();
  await wait(() => !message("Deleted again"));
});
