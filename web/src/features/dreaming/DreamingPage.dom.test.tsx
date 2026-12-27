import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";
import { settled } from "../../lib/pageWait";

GlobalRegistrator.register({ width: 390, height: 844 });
afterAll(() => GlobalRegistrator.unregister());
// One live connection for the whole file, as in a browser.
let live = null as { onmessage?: (e: { data: string }) => void } | null;
Object.assign(globalThis, { EventSource: class { constructor() { live = this as typeof live; } addEventListener() {} close() {} }, BroadcastChannel: undefined });
const { DreamingPage } = await import("./DreamingPage");
const { Toaster } = await import("../../components/toast");
const { useState } = await import("react");
const { createRoot } = await import("react-dom/client");
const { flushSync } = await import("react-dom");

// The contract's own examples (contracts/api.md, "Dreaming").
const STATE = {
  settings: { at: "05:40", boards: [{ slug: "kanban", name: "kanban", on: true }, { slug: "personal", name: "personal", on: false }] },
  running: null, nextAt: "2026-12-27T21:40:00.000Z", waiting: null as string | null, latest: "2026-12-26", used: { days: 7, nights: 6, ai: "Claude", weekPercent: 4, costUsd: 2.1 },
};
const CHANGE = {
  id: "d_9k2m", kind: "file", action: "edited", target: "AGENTS.md", title: "The quick build works for one test file too",
  before: "A plain bun test looks for the release build.", after: "Point it at the quick build with the line below.",
  why: "Two runs lost about 10 minutes each on this.", sources: [{ slug: "west", ticketId: "t_20261220_ab12", title: "Fix the 4 backlog tests" }],
  undo: true, undoneAt: null as string | null, stuck: null as string | null,
};
const night = { at: "2026-12-25T21:40:00.000Z", endedAt: "2026-12-25T21:49:00.000Z", state: "done", error: null, messages: 131, boardsRead: 3, weekPercent: 1, costUsd: 0.4 };
const board = (over = {}) => ({ slug: "kanban", name: "kanban", shared: false, changes: [], tickets: [], noticed: [], turnedDown: [], ...over });
const FULL = {
  date: "2026-12-26", older: "2026-12-25", newer: null, state: "done", nights: [night], quietBoards: 8,
  boards: [board({ slug: null, name: "Shared by all boards", noticed: [{ id: "n", text: "You ask", times: 2, days: 1 }] }), board({
    changes: [CHANGE],
    tickets: [{ slug: "kanban", ticketId: "t_20261226_cd34", title: "Show live", why: "You ask for it.", status: "backlog" }],
    noticed: [{ id: "asks-if-live", text: "You ask “is it live?”", times: 4, days: 3 }],
    turnedDown: [{ id: "n_41x", title: "Always run every test", why: "It contradicts your rule.", by: "help" }],
  })],
};
const QUIET = { date: "2026-12-25", older: null, newer: "2026-12-26", state: "nothing", nights: [{ ...night, state: "nothing" }], boards: [], quietBoards: 0 };

type Answer = (path: string, method: string, body: any) => unknown;
const refuse = (status: number, error: string) => Response.json({ error }, { status });
const answers = (over: Record<string, unknown> = {}): Answer => (path) => over[path] ?? ({
  "": STATE, "/days/latest": FULL, "/days/2026-12-26": FULL, "/days/2026-12-25": QUIET } as Record<string, unknown>)[path] ?? refuse(404, "nothing is kept for that date");

let close = () => {};
afterEach(() => close());
async function page(answer: Answer) {
  const original = globalThis.fetch;
  const calls: string[] = [], opened: string[] = [];
  globalThis.fetch = (async (path: string, init?: RequestInit) => {
    const method = init?.method ?? "GET", at = path.replace("/api/dreaming", ""), body = init?.body ? JSON.parse(String(init.body)) : null;
    calls.push(`${method} ${at}${body && Object.keys(body).length ? ` ${JSON.stringify(body)}` : ""}`);
    const v = answer(at, method, body);
    return v instanceof Response ? v.clone() : Response.json(v);
  }) as typeof fetch;
  function Host() {
    const [day, setDay] = useState<string | null>(null);
    return <><DreamingPage board={{ slug: "kanban", name: "kanban" }} day={day} onDay={setDay} onOpenTicket={(b, t) => opened.push(`${b}/${t}`)} /><Toaster /></>;
  }
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  flushSync(() => root.render(<Host />));
  await settled(20);
  close = () => { root.unmount(); host.remove(); globalThis.fetch = original; close = () => {}; };
  const button = (name: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => (b.getAttribute("aria-label") ?? b.textContent)?.trim().startsWith(name))!;
  return {
    calls, opened, button, text: () => host.textContent!, get: <T extends HTMLElement>(s: string) => document.querySelector<T>(s)!,
    click: async (name: string) => { button(name).click(); await settled(20); },
    /** A live event, as the server sends it. */
    event: async (date: string | null) => { live!.onmessage!({ data: JSON.stringify({ type: "dreaming.updated", date }) }); await settled(20); },
  };
}

test("the newest day by board, a filter, and the arrows go day by day", async () => {
  const p = await page(answers());
  expect(p.get("h1").textContent).toStartWith("Sat 26 Dec");
  expect(p.text()).toContain("1 change, 1 ticket. Read 131 messages on 3 boards, took 9 minutes");
  expect(p.text()).toContain("8 other boards had nothing new.");
  expect(p.button("Day after").getAttribute("aria-disabled")).toBe("true");
  await p.click("Shared by all boards");
  expect([...document.querySelectorAll("section")].map((s) => s.hidden)).toEqual([false, true]);
  await p.click("Everything");
  expect([...document.querySelectorAll("section")].map((s) => s.hidden)).toEqual([false, false]);
  await p.click("Day before");
  expect(p.get("h1").textContent).toStartWith("Fri 25 Dec");
  expect(p.text()).toContain("Nothing to change. Read 131 messages");
  await p.click("Day after");
  expect(p.get("h1").textContent).toStartWith("Sat 26 Dec");
});

test("a failed night and a quiet one don't say what the boards had, and a day says a thing once", async () => {
  const failed = { ...FULL, state: "failed", nights: [{ ...night, state: "failed", error: { code: "limit", text: "Claude was at its limit" } }] };
  const p = await page(answers({ "/days/latest": failed, "/days/2026-12-26": failed, "/days/2026-12-25": { ...QUIET, state: "idle", quietBoards: 9 } }));
  expect(p.text()).toContain("Stopped halfway. Claude was at its limit.");
  expect(p.text()).toContain("The quick build works");
  expect(p.text()).not.toContain("had nothing new");
  await p.click("Day before");
  expect(p.get(".drm-day").textContent).toBe("Nothing new. No AI was started.");
});

test("tickets open on their own board, also a change's source", async () => {
  const p = await page(answers());
  await p.click("Open: Show live");
  const source = p.get<HTMLAnchorElement>(".drm a");
  expect([source.textContent, source.getAttribute("href")]).toEqual(["“Fix the 4 backlog tests”", "#/west/t_20261220_ab12"]);
  source.click();
  expect(p.opened).toEqual(["kanban/t_20261226_cd34", "west/t_20261220_ab12"]);
});

test("Undo turns into Redo; a refused one says why and changes nothing", async () => {
  let refused = false;
  const p = await page((path, method, body) => path.endsWith("/undo") ? (refused ? refuse(409, "AGENTS.md has changed since.") : { ...CHANGE, undoneAt: "2026-12-26T09:00:00.000Z" })
    : path.endsWith("/redo") ? CHANGE : answers()(path, method, body));
  await p.click("Undo: The quick build");
  expect(p.get(".undone")).toBeTruthy();
  await p.click("Redo: The quick build");
  expect(p.get(".undone")).toBeNull();
  refused = true;
  const before = [p.text(), p.button("Undo").outerHTML];
  await p.click("Undo: The quick build");
  expect(p.get(".drm-row [role=alert]").textContent).toBe("AGENTS.md has changed since.");
  expect([p.text().replace("AGENTS.md has changed since.", ""), p.button("Undo").outerHTML]).toEqual(before);
  expect(p.calls.filter((c) => c.startsWith("POST"))).toEqual(["POST /changes/d_9k2m/undo", "POST /changes/d_9k2m/redo", "POST /changes/d_9k2m/undo"]);
});

test("a change that can't be undone has no button and says why", async () => {
  const stuck = { ...FULL, boards: [board({ changes: [{ ...CHANGE, undo: false, stuck: "The file is gone." }] })] };
  const p = await page(answers({ "/days/latest": stuck }));
  expect(p.button("Undo")).toBeUndefined();
  expect(p.text()).toContain("Can’t be undone: The file is gone.");
});

test("an event refreshes the day being read, with its folds open, also when a newer night has started", async () => {
  let day: any = FULL;
  const p = await page((path, method, body) => path === "/days/2026-12-26" ? day : path === "/days/latest" ? (day === FULL ? FULL : { ...QUIET, date: "2026-12-27" }) : answers()(path, method, body));
  const folds = () => [...document.querySelectorAll("details")];
  folds().forEach((d) => { d.open = true; });
  const kept = folds();
  day = { ...FULL, newer: "2026-12-27", boards: [FULL.boards[0], { ...FULL.boards[1], changes: [{ ...CHANGE, title: "New words" }] }] };
  await p.event("2026-12-27");
  expect(p.get("h1").textContent).toStartWith("Sat 26 Dec");
  expect(p.text()).toContain("New words");
  expect(folds()).toEqual(kept);
  expect(folds().every((d) => d.open)).toBe(true);
  expect(p.button("Day after").getAttribute("aria-disabled")).toBeNull();
  // Settings only: the day isn't read again.
  const reads = p.calls.length;
  await p.event(null);
  expect(p.calls.slice(reads)).toEqual(["GET "]);
});

test("the settings: a switch and the time save by themselves, a refused switch goes back and says why", async () => {
  let state: any = STATE;
  let refused = false;
  const p = await page((path, method, body) => {
    if (method !== "PATCH") return path ? answers()(path, method, body) : state;
    if (refused) return refuse(403, "Only you can change this.");
    state = { ...state, settings: { at: body.at ?? state.settings.at, boards: state.settings.boards.map((b: any) => ({ ...b, on: body.boards?.[b.slug] ?? b.on, suggest: body.suggest?.[b.slug] ?? b.suggest })) } };
    return state;
  });
  await p.click("Dreaming settings");
  const switches = () => [...document.querySelectorAll<HTMLInputElement>("[role=switch]")];
  // Dreaming's switches, then those of Suggested work.
  expect(switches().map((s) => s.checked)).toEqual([true, false, false, false]);
  expect(p.get("[role=dialog]").textContent).toContain("4% of your weekly Claude plan");
  switches()[1].click();
  await settled(20);
  switches()[2].click();
  await settled(20);
  expect(switches().map((s) => s.checked)).toEqual([true, true, true, false]);
  refused = true;
  switches()[0].click();
  await settled(20);
  expect(switches().map((s) => s.checked)).toEqual([true, true, true, false]);
  expect(p.get("[role=dialog] [role=alert]").textContent).toBe("Only you can change this.");
  refused = false;
  const time = p.get<HTMLInputElement>("[type=time]");
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(time, "06:15");
  time.dispatchEvent(new Event("input", { bubbles: true }));
  await settled(20);
  // Closed without leaving the field first.
  await p.click("Done");
  expect(p.calls.filter((c) => c.startsWith("PATCH"))).toEqual(['PATCH  {"boards":{"personal":true}}', 'PATCH  {"suggest":{"kanban":true}}', 'PATCH  {"boards":{"kanban":false}}', 'PATCH  {"at":"06:15"}']);
});

test("first use says what it does and turns the open board on; then the first night is named", async () => {
  let on = false;
  const off = () => ({ ...STATE, latest: null, nextAt: on ? STATE.nextAt : null, settings: { at: "05:40", boards: STATE.settings.boards.map((b) => ({ ...b, on: on && b.slug === "kanban" })) } });
  const p = await page((path, method) => { if (path) return refuse(404, "no night yet"); if (method === "PATCH") on = true; return off(); });
  expect(p.text()).toContain("Every night an AI reads what happened on the boards you choose");
  await p.click("Turn on for kanban");
  expect(p.calls).toContain('PATCH  {"boards":{"kanban":true}}');
  expect(p.text()).toContain("No night has run yet");
});

test("a day that can't be read says so, tries again, and the way back stays", async () => {
  let broken = true;
  const p = await page((path, method, body) => path === "/days/2026-12-25" && broken ? refuse(500, "the file is damaged") : answers()(path, method, body));
  await p.click("Day before");
  expect(p.get("[role=alert]").textContent).toContain("the file is damaged");
  await p.click("Day after");
  expect(p.text()).toContain("The quick build works");
  await p.click("Day before");
  broken = false;
  await p.click("Retry");
  expect(p.text()).toContain("Nothing to change. Read 131 messages");
});

test("a night that is due but not running says why, on the day being read and before the first one", async () => {
  let state: any = STATE;
  const late = "Tonight’s run waits for the board to restart. It starts right after.";
  const p = await page((path, method, body) => path ? answers()(path, method, body) : state);
  expect(p.text()).not.toContain("Tonight");
  state = { ...STATE, waiting: "restart" };
  await p.event(null);
  expect(p.text().split(late)).toHaveLength(2);
  state = { ...STATE, waiting: "failed" };
  await p.event(null);
  expect(p.text()).toContain("Tonight’s run couldn’t start.");
  expect(p.text()).not.toContain(late);
  state = { ...STATE, running: { at: STATE.nextAt, step: "reading" } };
  await p.event(null);
  expect(p.text()).not.toContain("Tonight");
  close();
  const first = await page((path) => path ? refuse(404, "no night yet") : { ...STATE, latest: null, waiting: "restart" });
  expect(first.text()).toContain(late);
  expect(first.text()).not.toContain("The first one starts");
});
