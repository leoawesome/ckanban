// A teammate's visits to other boards in its chat: a line for each on its way, its sign-in, what failed, and where it was.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { settled } from "../../lib/pageWait";

GlobalRegistrator.register({ url: "http://localhost:4000/#/~chat" });
afterAll(() => GlobalRegistrator.unregister());
Object.assign(globalThis, { EventSource: class { addEventListener() {} close() {} } });
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
const { createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { ChatEntries } = await import("./ChatEntries");
const { chatRows } = await import("./chatRows");
const { soloAction } = await import("../chat/soloAlert");

const at = (min: number) => new Date(Date.UTC(2026, 11, 1, 8, min)).toISOString();
const ms = (min: number) => Date.parse(at(min));
const visit = (board: string, more: object = {}) => ({ board, name: board === "flowers" ? "Flower shop" : "Corner bakery", chat: `trip-${board}`, asked: ms(1), state: "away", since: new Date(Date.now() - 25_000).toISOString(), ended: null, activity: "browser-shop: browser click", until: null, why: null, signInPause: null, waits: null, ...more });
const done = (board: string, more: object = {}) => ({ board, name: board === "flowers" ? "Flower shop" : "Corner bakery", chat: `trip-${board}`, state: "back", took: 60_000, ...more });
const pause = { browser: "shop", browserName: "Flower shop", site: "admin.example", siteName: "Shop Admin", url: null, since: at(1), endsAt: at(31) };
const asked = [{ uuid: "u1", at: at(1), kind: "user", text: "How much today?" }, { uuid: "r1", at: at(2), kind: "reply", text: "Looking.", tickets: [], saved: null, asked: ms(1) }];
const answer = (visited: object[], uuid = "r2", min = 5) => ({ uuid, at: at(min), kind: "reply", text: "The answer.", tickets: [], saved: null, asked: ms(1), visited });

const mira = { bot: "mira", label: "Mira" };
const mate = (more: object = {}) => visit("flowers", { chat: "trip-mira", to: mira, messages: 1, ...more });
const said = (min: number, fromName: string, toName: string, text: string, what = "said") => ({ n: min, at: at(min), what, from: fromName.toLowerCase(), fromName, to: toName.toLowerCase(), toName, text });
let talk = { board: "flowers", chat: "trip-mira", by: "Pip", byUser: true, entries: [said(3, "Mira", "Pip", "Which size?"), said(4, "Pip", "Mira", "Size 14.")], older: 90 as number | null };
let root: ReturnType<typeof createRoot>, calls: string[];
const original = globalThis.fetch;
beforeEach(() => {
  calls = [];
  globalThis.fetch = (async (path: string, init: RequestInit = {}) => {
    // The plainer versions of replies, which every chat asks for.
    if (path.endsWith("/simplified")) return Response.json({});
    calls.push(`${init.method ?? "GET"} ${new URL(path, location.href).pathname}${init.method === "POST" && init.body !== "{}" ? ` ${init.body}` : ""}`);
    if (path.includes("/conversation")) return Response.json({ entries: [{ uuid: "a", role: "user", kind: "text", at: at(2), text: "Look up the sales\n\n<ckanban-context note=\"x\">secret</ckanban-context>" }, { uuid: "b", role: "assistant", kind: "text", at: at(3), text: "52 euro." }], start: 0, total: 2 });
    if (path.includes("/talks/")) return Response.json(path.includes("before=") ? { ...talk, entries: [said(1, "Pip", "Mira", "The tags print too small.")], older: null } : talk);
    return Response.json({ ok: true });
  }) as unknown as typeof fetch;
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => { root.unmount(); document.body.innerHTML = ""; globalThis.fetch = original; });

let pressed = 0;
async function show(entries: object[], live: object[] | null) {
  root.render(createElement(ChatEntries, { rows: chatRows(entries as any), home: "shop", onAsks() {}, onPressed() {}, tickets: {}, current: null, who: { bot: "pip", label: "Pip" }, onOpenTicket() {}, onChange() {}, ...(live ? { visits: { bot: "pip", label: "Pip", live: live as any, onPressed: () => { pressed++; } } } : {}) }));
  await settled();
}
const rows = () => [...document.querySelectorAll(".visit")].map((r) => [...r.querySelectorAll(".visit-words > span")].map((s) => s.textContent));
const buttons = () => [...document.querySelectorAll<HTMLButtonElement>(".visit button")];
const press = async (text: string) => { buttons().find((b) => b.textContent === text)!.click(); await settled(); };
/** The entry a visit's line stands under: its turn comes right after the one with that reply's words. */
const entryOf = (v: Element) => { const turn = v.closest(".turn"); return (turn?.matches("[data-entry]") ? turn : turn?.classList.contains("chatp-rows") ? turn.previousElementSibling : null)?.getAttribute("data-entry") ?? "end"; };
const under = () => [...document.querySelectorAll(".visit")].map(entryOf);

test("a line for each board under the reply that sent them, with Stop; one that is back says so", async () => {
  await show(asked, [visit("flowers"), visit("bakery", { state: "back", since: at(1), ended: at(2) })]);
  expect(rows()).toEqual([["At Flower shop", "Using Browser shop", "25s"], ["Back from Corner bakery", "Has its answer", "1m"]]);
  expect(under()).toEqual(["r1", "r1"]);
  expect(buttons().map((b) => b.getAttribute("aria-label"))).toEqual(["Stop: Flower shop"]);
  const before = pressed;
  await press("Stop");
  expect(calls).toEqual(["POST /api/chat-page/chats/pip/trips/flowers/trip-flowers/stop"]);
  expect(pressed).toBe(before + 1);
});

test("before its reply is saved a line stands at the end; it says whose turn it is, and when a limit ends", async () => {
  const by = { title: "Weekly stock check", since: new Date(Date.now() - 6 * 60_000 - 1000).toISOString() };
  await show([asked[0]], [visit("flowers", { waits: { browser: "Shop", by } }), visit("bakery", { until: at(40), activity: null })]);
  expect(under()).toEqual(["end", "end"]);
  expect(rows()[0]).toEqual(["At Flower shop", "Waiting for the browser", "Used by “Weekly stock check” · 6 min"]);
  expect(rows()[1][1]).toBe("Waiting for the usage limit to end");
  expect(rows()[1][2]).toStartWith("Goes on by itself at ");
});

test("a sign-in is on the line: Sign in, then I'm signed in while the window is open", async () => {
  await show(asked, [visit("flowers", { signInPause: pause })]);
  expect(rows()).toEqual([["Needs you · Flower shop", "Sign in to Shop Admin", "In the Flower shop browser. Pip goes on by itself after that."]]);
  expect(buttons().map((b) => b.textContent)).toEqual(["Sign in", "Stop"]);
  await press("Sign in");
  await show(asked, [visit("flowers", { signInPause: { ...pause, window: "open" } })]);
  await press("I'm signed in");
  expect(calls).toEqual(["open", "done"].map((w) => `POST /api/board-browsers/shop/sign-in-pause/${w} {"slug":"flowers","ticket":"trip-flowers"}`));
});

test("under the answer: why one didn't work with Try again, and where the teammate was, which opens what it did there", async () => {
  await show([...asked, answer([done("bakery"), done("flowers", { state: "failed", why: "The page didn't load." })])], []);
  expect(rows()[0].slice(0, 2)).toEqual(["Didn't work · Flower shop", "The page didn't load."]);
  expect(document.querySelector(".visited")!.textContent).toBe("Visited Corner bakery");
  await press("Try again");
  expect(calls).toEqual(["POST /api/chat-page/chats/pip/trips/flowers/trip-flowers/again"]);
  document.querySelector<HTMLButtonElement>(".visited button")!.click();
  await settled();
  expect(calls.at(-1)).toBe("GET /api/profiles/bakery/chats/trip-bakery/conversation");
  expect(document.body.textContent).toContain("Look up the sales");
  expect(document.body.textContent).toContain("52 euro.");
  expect(document.body.textContent).not.toContain("secret");
});

test("tried again it goes on in its place; a later answer about it takes the button away, and a search's page has none", async () => {
  const failed = answer([done("flowers", { state: "failed", why: "No page." })]);
  await show([...asked, failed], [visit("flowers")]);
  expect(under()).toEqual(["r2"]);
  expect(rows()[0][0]).toBe("At Flower shop");
  await show([...asked, failed, answer([done("flowers", { state: "failed", why: "Still none." })], "r3", 8)], []);
  expect(rows().map((r) => r[1])).toEqual(["No page.", "Still none."]);
  expect(buttons()).toHaveLength(1);
  // Sent there again by a new question: under that question's reply.
  await show([...asked, failed, { uuid: "u2", at: at(9), kind: "user", text: "And now?" }, { ...asked[1], uuid: "r4", at: at(10), asked: ms(9) }], [visit("flowers", { asked: ms(9) })]);
  expect(under()).toEqual(["r2", "r4"]);
  await show([...asked, failed], null);
  expect(buttons()).toHaveLength(0);
});

test("a visit's sign-in alert opens the teammate's chat", () => {
  const a = soloAction({ signIn: { browserId: "shop", browserName: "Shop", site: "Shop Admin", chat: "pip" }, automation: null } as any)!;
  expect(a.label).toBe("Open chat");
  a.run();
  expect(location.hash).toBe("#/~chat/pip");
});

test("a message to a teammate: whom it asks, the number of messages once there are several, whom that one waits for", async () => {
  await show(asked, [mate()]);
  expect(rows()).toEqual([["Asking Mira", "Using Browser shop", "25s"]]);
  expect(buttons().map((b) => b.getAttribute("aria-label"))).toEqual(["Stop: Mira"]);
  await show(asked, [mate({ messages: 12, helper: "Sam" })]);
  expect(rows()[0].slice(0, 3)).toEqual(["Asking Mira", "Waiting for Sam", "12 messages · 25s"]);
  await show(asked, [mate({ state: "back", messages: 2, ended: at(3) })]);
  expect(rows()[0].slice(0, 2)).toEqual(["Mira answered", "Pip is reading the answer"]);
  await press("Stop");
  expect(calls).toEqual(["POST /api/chat-page/chats/pip/trips/flowers/trip-mira/stop"]);
});

test("the sign-in of one asked in turn goes to that one's chat", async () => {
  await show(asked, [mate({ helper: "Sam", signInPause: pause, signInAt: { board: "bakery", chat: "trip-sam" } })]);
  expect(rows()[0]).toEqual(["Needs you · Mira", "Sign in to Shop Admin", "In the Flower shop browser. Sam goes on by itself after that."]);
  await press("Sign in");
  expect(calls).toEqual(['POST /api/board-browsers/shop/sign-in-pause/open {"slug":"bakery","ticket":"trip-sam"}']);
});

test("after the answer Asked Mira opens who said what to whom, with what came before; while it goes on the line does", async () => {
  const v = done("flowers", { chat: "trip-mira", to: mira });
  await show([...asked, answer([v, done("bakery")])], []);
  expect([...document.querySelectorAll(".visited")].map((x) => x.textContent)).toEqual(["Asked Mira", "Visited Corner bakery"]);
  document.querySelector<HTMLButtonElement>(".visited button")!.click();
  await settled();
  expect(calls.filter((c) => c.includes("/chats/"))).toEqual(["GET /api/chat-page/chats/pip/talks/flowers/trip-mira"]);
  const dialog = document.querySelector('[role="dialog"]')!;
  expect(dialog.textContent).toContain("Pip and Mira");
  expect(dialog.textContent).toContain("Pip sent this because you asked.");
  [...dialog.querySelectorAll("button")].find((b) => b.textContent === "Show earlier messages")!.click();
  await settled();
  expect([...dialog.querySelectorAll(".exchange-line")].map((l) => [l.querySelector("b")!.textContent, l.querySelector(".md")!.textContent!.trim()])).toEqual([
    ["Pip to Mira", "The tags print too small."], ["Mira to Pip", "Which size?"], ["Pip to Mira", "Size 14."]]);
  await show([...asked, answer([v])], [mate({ messages: 4 })]);
  expect([...document.querySelectorAll(".visited")].map((x) => x.textContent)).toEqual(["4 messages"]);
});

test("the one who was asked has one quiet line that opens the same; one that is gone has no button", async () => {
  const line = (state: string) => ({ uuid: "q", at: at(3), kind: "asked", from: { bot: "pip", label: "Pip" }, board: "flowers", chat: "trip-mira", text: "When can this be fixed?", state, ended: null });
  for (const [state, words] of [["back", "Answered"], ["away", "Not answered yet"], ["failed", "Couldn't answer"], ["stopped", "Stopped"]]) {
    await show([line(state)], null);
    expect(rows()[0].slice(0, 2)).toEqual(["Pip asked Pip", "When can this be fixed?"]);
    expect(rows()[0][2]).toStartWith(`${words} · `);
  }
  await press("Read it");
  expect(calls.filter((c) => c.includes("/chats/"))).toEqual(["GET /api/chat-page/chats/pip/talks/flowers/trip-mira"]);
  await show([line("gone")], null);
  expect(buttons()).toHaveLength(0);
});
