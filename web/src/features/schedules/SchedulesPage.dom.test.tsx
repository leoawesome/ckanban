import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/#/west" });
let live: { onmessage?: (m: { data: string }) => void } = {};
Object.assign(globalThis, { EventSource: class { constructor() { live = this as typeof live; } addEventListener() {} close() {} }, BroadcastChannel: undefined });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());
const { act, createElement, useState } = await import("react");
const { createRoot } = await import("react-dom/client");
const { SchedulesPage } = await import("./SchedulesPage");
const { useDiscardAsk } = await import("../../hooks/useDiscardAsk");

const boards = [{ slug: "west", name: "West" }, { slug: "east", name: "East" }, { slug: "north", name: "North" }];
const schedule = (board: string) => ({ id: "same", board, name: `${board} digest`, title: "Digest", body: "", mode: "auto", cron: "0 9 * * *", summary: "Daily", enabled: true,
  skipIfRunning: true, tags: [], active: false, lastError: null, lastFiredAt: null, nextRunAt: null });
const loop = (board: string) => ({ id: "same", board, name: `${board} watcher`, enabled: true, state: "ok", problems: [], everyMinutes: 5, lastCheckedAt: null, lastError: null,
  service: "Mail", script: "", passes: [], passViews: [], lastItems: [], lastFound: 0, instructions: "", column: "backlog", askClaude: { on: false } });
const job = (board: string) => ({ id: "same", board, name: `${board} job`, state: "scheduled", at: "2030-01-01T12:00:00Z", action: { kind: "command", command: "true" },
  sourceTicketId: "t_1", tickets: { t_1: `${board} source` } });

async function page(run: (t: {
  calls: string[]; text: () => string; click: (label: string) => Promise<void>; choose: (dropdown: string, label: string) => Promise<void>;
  emit: (e: object) => Promise<void>; opened: string[]; field: (selector: string, value: string) => Promise<void>;
}) => Promise<void>) {
  const original = globalThis.fetch;
  const calls: string[] = [];
  const opened: string[] = [];
  const items = { schedules: schedule, loops: loop, jobs: job };
  globalThis.fetch = (async (path: string, init: RequestInit) => {
    const url = new URL(path, location.href);
    const q = url.searchParams;
    calls.push(`${init?.method ?? "GET"} ${url.pathname}${url.search}`);
    if (url.pathname === "/api/routines") {
      const make = items[q.get("kind") as keyof typeof items];
      const counts = boards.map(b => ({ ...b, total: b.slug === "north" ? 0 : 1, finished: 0, batch: null, ...(b.slug === "north" ? { error: "locked" } : {}) }));
      const rows = [make("west"), make("east")];
      return Response.json({ boards: counts, total: 2, finished: 0, offset: 0, rows, detail: rows.find(r => r.board === q.get("board")) ?? rows[0] });
    }
    const own = /^\/api\/profiles\/(\w+)\/(schedules|loops|jobs)$/.exec(url.pathname);
    if (own && init.method === "GET") {
      const row = items[own[2] as keyof typeof items](own[1]);
      return Response.json({ rows: [row], detail: row, total: 1, finished: 0, offset: 0, batch: null });
    }
    if (url.pathname.endsWith("/teammates")) return Response.json({ teammates: [
      { name: "sam", label: "Sam", handle: "sam", botId: "bot1", runsOn: { ai: "claude" }, isDefault: true },
      { name: "kim", label: "Kim", handle: "kimmy", botId: "bot2", runsOn: { ai: "codex" } },
    ] });
    if (url.pathname === "/api/passes") return Response.json({ passes: [] });
    if (q.get("scope") === "routine") return Response.json({ total: 1, tickets: [{ id: "t_9", title: "Made ticket", status: "done", createdAt: "2026-12-01" }] });
    if (init?.method && init.method !== "GET" && !url.pathname.includes("bot-homes")) return Response.json({ entry: { kind: "fired" } });
    return new Promise(() => {});
  }) as unknown as typeof fetch;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  function Shell() {
    const [tab, setTab] = useState<"schedules" | "automations">("schedules");
    const [dirty, setDirty] = useState(false);
    const ask = useDiscardAsk(dirty);
    return createElement("div", null, ask.dialog, createElement(SchedulesPage, {
      tab, onTab: t => ask.leave(() => setTab(t)), leave: ask.leave, onDirty: setDirty, profile: boards[0] as any, boards: boards as any, tickets: [],
      scheduleTick: 0, jobTick: 0, loopTick: 0, link: { jobs: null, loop: null }, onUnlink() {}, onClose() {}, onEnter() {}, onOpenConnections() {},
      onOpenTicket: (id: string, board: string) => { opened.push(board + "/" + id); },
    }));
  }
  const press = (el?: HTMLElement | null) => { if (!el) throw Error("missing: " + document.body.textContent?.slice(0, 900)); return act(async () => { el.click(); await Bun.sleep(5); }); };
  const click = (label: string) => press([...document.querySelectorAll<HTMLElement>("button")].find(b => (b.getAttribute("aria-label") ?? b.textContent?.trim()) === label));
  try {
    await act(async () => { root.render(createElement(Shell)); await Bun.sleep(5); });
    await run({
      calls, opened, click, text: () => document.body.textContent ?? "",
      choose: async (dropdown, label) => {
        await click(dropdown);
        await press([...document.querySelectorAll<HTMLElement>('[role="option"]')].find(o => o.textContent?.includes(label)));
      },
      emit: e => act(async () => { live.onmessage?.({ data: JSON.stringify(e) }); await Bun.sleep(330); }),
      field: (selector, value) => act(async () => {
        const el = document.querySelector<HTMLInputElement>(selector)!;
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value);
        el.dispatchEvent(new Event("input", { bubbles: true }));
      }),
    });
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.fetch = original;
  }
}

test("all boards: groups by board, names one it can't read, and acts on the item's own board", () => page(async t => {
  expect(t.text()).toContain("west digest");
  expect(t.text()).not.toContain("east digest");
  await t.choose("Boards shown", "All boards");
  const groups = () => [...document.querySelectorAll(".routine-list .routine-group .routine-board > span:last-child")].map(g => g.textContent);
  expect(groups()).toEqual(["West", "East"]);
  expect(t.text()).toContain("Couldn't read North. The other boards are shown.");
  // Same id on both boards: only the picked one is marked and changed.
  const pick = (name: string) => act(async () => {
    [...document.querySelectorAll<HTMLElement>(".routine-item")].find(b => b.textContent?.includes(name))!.click();
    await Bun.sleep(5);
  });
  await pick("east digest");
  expect([...document.querySelectorAll('.routine-item[aria-current="true"] strong')].map(b => b.textContent)).toEqual(["east digest"]);
  expect(document.querySelector(".routine-sub")?.textContent).toContain("East");
  t.calls.length = 0;
  await t.click("Pause");
  await t.click("Run now");
  await act(async () => document.querySelector<HTMLElement>(".routine-link")!.click());
  expect(t.calls.filter(c => !c.startsWith("GET"))).toEqual(["PATCH /api/profiles/east/schedules/same", "POST /api/profiles/east/schedules/same/run"]);
  expect(t.opened).toEqual(["east/t_9"]);
  // The choice stays on the other tab.
  await t.click("Automations");
  expect(groups()).toEqual(["West", "East"]);
  await pick("east watcher");
  t.calls.length = 0;
  await t.click("Pause");
  await t.click("Check now");
  expect(t.calls.filter(c => !c.startsWith("GET"))).toEqual(["PATCH /api/profiles/east/loops/same", "POST /api/profiles/east/loops/same/check"]);
}));

test("all boards: New asks which board, starting on the top bar's", () => page(async t => {
  await t.choose("Boards shown", "All boards");
  await t.click("New schedule");
  expect(t.text()).toContain("Which board?");
  expect(document.querySelector('.modal [aria-label="Board"]')?.textContent).toContain("West");
  await t.choose("Board", "East");
  await t.click("Continue");
  expect(t.text()).toContain("New schedule · East");
  expect(t.calls.some(c => c.startsWith("GET /api/profiles/east/teammates"))).toBe(true);
}));

test("one-time jobs follow the dropdown, and an unsaved time asks before the board or tab changes", () => page(async t => {
  await act(async () => { [...document.querySelectorAll<HTMLElement>(".routine-item")][0].click(); await Bun.sleep(5); });
  expect(t.text()).toContain("west job");
  await t.choose("Boards shown", "East");
  await act(async () => { [...document.querySelectorAll<HTMLElement>(".routine-item")][0].click(); await Bun.sleep(5); });
  expect(t.text()).toContain("east job");
  expect(t.text()).toContain("Scheduled by east source");
  await t.click("Change time");
  await t.field(".job-time input", "2030-02-02T10:00");
  await t.click("Automations");
  expect(t.text()).toContain("Discard changes?");
  await t.click("Cancel");
  await t.choose("Boards shown", "All boards");
  expect(t.text()).toContain("Discard changes?");
  await t.click("Discard");
  expect(t.calls.some(c => c.startsWith("GET /api/routines?kind=schedules&offset=0"))).toBe(true);
}));

test("live changes refresh items of the other boards shown", () => page(async t => {
  const reads = () => t.calls.filter(c => c.includes("/api/routines?kind=schedules&offset=")).length;
  await t.emit({ type: "schedule.updated", profile: "east", id: "same", schedule: null });
  expect(reads()).toBe(0);
  await t.choose("Boards shown", "All boards");
  const before = reads();
  await t.emit({ type: "schedule.updated", profile: "east", id: "same", schedule: null });
  expect(reads()).toBe(before + 1);
}));

test("Routines: a plain heading and a teammate dropdown with faces and handles", () => page(async t => {
  await act(async () => { [...document.querySelectorAll<HTMLElement>(".routine-item")][1].click(); await Bun.sleep(5); });
  expect(document.querySelector(".routine-mates h2")?.textContent).toBe("Routines");
  expect(document.querySelector(".routine-content details")).toBeNull();
  const trigger = document.querySelector('button[aria-label="Teammate"]')!;
  expect(trigger.textContent).toBe("Sam");
  expect(trigger.querySelector(".tm-face")).toBeTruthy();
  await t.click("Teammate");
  const options = [...document.querySelectorAll('[role="option"]')];
  expect(options.map(o => o.querySelector(".select-label")?.textContent)).toEqual(["Sam@sam", "Kim@kimmy"]);
  expect(options.every(o => o.querySelector(".tm-face"))).toBe(true);
}));
