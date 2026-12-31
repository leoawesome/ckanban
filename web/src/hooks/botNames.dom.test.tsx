// The list of teammates comes after the tickets (right after a restart by seconds, or not at all). Until it is there
// nobody is "unknown": a card shows no name and an open ticket says "The teammate". Never an id.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import type { Profile, Ticket } from "../lib/api";
import type { BoardTeammates } from "../lib/api/types/teammates";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, EventSource: class { close() {} addEventListener() {} } });
afterAll(() => GlobalRegistrator.unregister());
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { BotNames, botNames } = await import("./botNames");
const { Card } = await import("../features/board/Card");
const { RowFace } = await import("../features/board/CardFoot");
const { TicketDrawer } = await import("../features/ticket/TicketDrawer");

const ROSA = "a".repeat(32), GONE = "b".repeat(32);
const list = { default: ROSA, teammates: [{ name: ROSA, handle: "rosa" }] } as unknown as BoardTeammates;
const at = "2026-12-01T00:00:00.000Z";
const entries = [
  { role: "user", kind: "text", uuid: "u1", text: "Change the hours", at },
  { role: "assistant", kind: "text", uuid: "a1", text: "Which days?", at },
  { role: "assistant", kind: "questions", uuid: "q1", text: "", at, questions: [{ question: "Open on Sunday?", options: [{ label: "Yes" }, { label: "No" }] }, { question: "Until when?", options: [{ label: "Five" }, { label: "Six" }] }] },
];
const ticketOf = (who: string, more: object = {}) => ({ id: "sample", teammate: who, title: "Opening hours", body: "b", status: "review", tags: [], needs: [], createdAt: at, updatedAt: at,
  sessionId: "s1", outcome: "questions", desk: { who, state: "need" }, attention: { kind: "questions", label: "Answer 2 questions", since: at },
  session: { lastMessage: { role: "assistant", text: "Which days?", at }, openQuestions: 2 }, ...more }) as unknown as Ticket;
let now: Ticket;
globalThis.fetch = (async (url: string) => {
  if (url.endsWith("/tickets/sample")) return Response.json(now);
  if (!url.includes("/conversation")) return new Response("", { status: 404 });
  return Response.json({ runs: [], files: [], options: [], start: 0, total: entries.length, entries });
}) as unknown as typeof fetch;

let root: ReturnType<typeof createRoot>;
beforeEach(() => { root = createRoot(document.body.appendChild(document.createElement("div"))); });
afterEach(async () => { await act(async () => root.unmount()); document.body.innerHTML = ""; localStorage.clear(); });

const wait = () => act(async () => { await new Promise((r) => setTimeout(r, 30)); });
const drawCard = (who: string, mates: BoardTeammates | null) => act(async () => root.render(createElement(BotNames.Provider, { value: botNames(mates) },
  createElement(Card, { ticket: ticketOf(who), column: "review", need: { open() {} } } as unknown as Parameters<typeof Card>[0]))));
async function drawTicket(who: string, mates: BoardTeammates | null, more: object = {}, width = 1280) {
  (window as unknown as { happyDOM: { setViewport(v: object): void } }).happyDOM.setViewport({ width, height: 844 });
  now = ticketOf(who, more);
  await act(async () => root.render(createElement(BotNames.Provider, { value: botNames(mates) },
    createElement(TicketDrawer, { profile: { slug: "sample", provider: "claude" } as Profile, ticket: now, tickets: [now], onOpenTicket() {}, onClose() {} }))));
  await wait();
}
/** Everything a person sees or hears: the text and the labels, titles and placeholders. */
const said = () => [document.body.textContent, ...[...document.querySelectorAll("*")].flatMap((e) => ["aria-label", "title", "placeholder", "alt"].map((a) => e.getAttribute(a)))].filter(Boolean).join("\n");

test("a card without the list shows the face and the status, no name; the name comes with the list", async () => {
  await drawCard(ROSA, null);
  expect(said()).not.toMatch(/unknown teammate|@teammate|a{32}/);
  expect(document.querySelector(".card-handle")).toBeNull();
  expect(document.querySelector(".card-face")?.getAttribute("aria-label")).toBe("Teammate");
  expect(document.querySelector(".card-state")?.textContent).toBeTruthy();
  await drawCard(ROSA, list);
  expect(document.querySelector(".card-handle")?.textContent).toBe("@rosa");
  expect(document.querySelector(".card-face")?.getAttribute("aria-label")).toBe("@rosa");
});

test("a Backlog row's face has no false name either", async () => {
  const row = (mates: BoardTeammates | null) => act(async () => root.render(createElement(BotNames.Provider, { value: botNames(mates) }, createElement(RowFace, { who: GONE, ai: "claude" }))));
  await row(null);
  expect(document.querySelector(".card-face")?.getAttribute("title")).toBe("Teammate");
  await row(list);
  expect(document.querySelector(".card-face")?.getAttribute("title")).toBe("@unknown teammate");
});

test("with the list, a teammate that was deleted is still unknown; a plain name shows at once", async () => {
  await drawCard(GONE, list);
  expect(document.querySelector(".card-handle")?.textContent).toBe("@unknown teammate");
  for (const mates of [null, list]) {
    await drawCard("claude", mates);
    expect(document.querySelector(".card-handle")?.textContent).toBe("@claude");
  }
});

for (const width of [1280, 390]) {
  test(`${width}: an open ticket without the list says "The teammate", with it the name`, async () => {
    await drawTicket(ROSA, null, {}, width);
    expect(said()).toContain("The teammate has 2 questions");
    expect(said()).not.toMatch(/unknown teammate|@teammate|@the teammate|a{32}/i);
    await drawTicket(ROSA, list, {}, width);
    expect(said()).toContain("@rosa has 2 questions");
    expect(said()).not.toMatch(/The teammate|a{32}/);
  });
}

test("the message box, a resting desk and a message that waits name nobody falsely", async () => {
  const more = [{ outcome: "done", desk: { who: ROSA, state: "done" }, attention: null },
    { outcome: "limit", desk: { who: ROSA, state: "rest", restsTill: "2099-01-01T10:00:00.000Z", since: at }, attention: null, queued: [{ id: "m1", text: "And Monday?", state: "held", at }] },
    { status: "in_progress", running: true, desk: { who: ROSA, state: "working" }, attention: null }];
  for (const m of more) for (const width of [1280, 390]) {
    await drawTicket(ROSA, null, m, width);
    expect(said()).not.toMatch(/unknown teammate|@teammate|@the teammate|a{32}/i);
    expect(said()).toMatch(/The teammate/);
  }
});

test("an open ticket with the list: a deleted teammate is unknown; claude shows in both", async () => {
  await drawTicket(GONE, list);
  expect(said()).toContain("@unknown teammate has 2 questions");
  for (const mates of [null, list]) {
    await drawTicket("claude", mates);
    expect(said()).toContain("@claude has 2 questions");
  }
});

test("a deleted teammate keeps its name and gets the mark and a grey face; a hidden one and a new one with its handle don't", async () => {
  const NEW = "c".repeat(32), HID = "d".repeat(32);
  const mates = { ...list, teammates: [{ name: NEW, handle: "vera" }], legacyOwners: [
    { name: GONE, handle: "vera", label: "Vera", hidden: false, deleted: true, now: null }, { name: HID, handle: "hugo", label: "hugo", hidden: true }] } as unknown as BoardTeammates;
  const marks = () => [...document.querySelectorAll(".gone-mark")].map((e) => e.textContent);
  await drawCard(GONE, mates);
  expect(document.querySelector(".card-handle")?.textContent).toBe("Vera");
  expect(marks()).toEqual(["Deleted"]);
  expect(document.querySelector(".dk-face")?.className).toContain("gone");
  await drawCard(NEW, mates);
  expect(document.querySelector(".card-handle")?.textContent).toBe("@vera");
  expect(marks()).toEqual([]);
  await drawCard(HID, mates);
  expect(marks()).toEqual([]);
  await drawTicket(GONE, mates, { outcome: "done", desk: { who: GONE, state: "done" }, attention: null });
  const turn = [...document.querySelectorAll(".turn-name")].find((e) => e.textContent?.includes("Vera"));
  expect(turn?.querySelector(".gone-mark")?.textContent).toBe("Deleted");
  expect(document.querySelector(".turn-av .gone, .turn-av.gone")).toBeTruthy();
});
