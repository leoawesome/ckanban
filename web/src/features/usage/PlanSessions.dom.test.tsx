// "What used the 5 hours": loading, the sessions and their arrows, a main ticket that opens, more rows, nothing yet, a
// cost that isn't known, a failed load, a session that is gone, and one step back.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());
Object.assign(globalThis, { EventSource: class { close() {} addEventListener() {} } });
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { api } = await import("../../lib/api");
const { PlanSessions } = await import("./PlanSessions");

const row = (id: string, percent: number, o: object = {}) => ({ kind: "ticket", board: "bakery", boardName: "Corner bakery", id, title: `Ticket ${id}`, bot: null, percent, working: false, parts: [], ...o });
const NOW = { id: "s3", current: true, start: "2026-12-27T08:00:00.000Z", end: "2026-12-27T13:00:00.000Z", percent: 46, seenAt: "2026-12-27T10:00:00.000Z" };
const answer = (o: object = {}) => ({ ready: true, session: NOW, earlier: "s2", later: null, known: true, rows: [row("a", 20)], total: 1, biggest: 20, rest: { percent: 4, kinds: ["alerts", "terminal"] }, ...o });

type Asked = [string | null, { offset?: number; limit?: number; fresh?: boolean }];
let asked: Asked[] = [];
let opened: unknown[] = [];
let backs = 0;
let root: ReturnType<typeof createRoot> | null = null;
async function show(reply: (...a: Asked) => unknown) {
  asked = [];
  opened = [];
  backs = 0;
  api.planSessions = (async (...a: Asked) => {
    asked.push(a);
    return reply(...a);
  }) as never;
  api.planTotals = (async () => ({ plans: { claude: {} } })) as never;
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root!.render(createElement(PlanSessions, { onBack: () => { backs++; }, onOpen: (to) => { opened.push([to.kind, to.board, to.id]); } })));
}
afterEach(async () => {
  await act(async () => root?.unmount());
  document.body.innerHTML = "";
});
const text = () => document.body.textContent!;
const button = (name: string) => [...document.querySelectorAll("button")].find((b) => b.getAttribute("aria-label") === name || b.textContent!.startsWith(name))!;
const tap = (name: string) => act(async () => button(name).click());

test("shows it is loading, then the current session with its rows and the rest", async () => {
  let give = (_: unknown) => {};
  await show(() => new Promise((r) => { give = r; }));
  expect(document.querySelector('[role="status"]')).not.toBeNull();
  await act(async () => give(answer()));
  expect(document.querySelector('[role="status"]')).toBeNull();
  expect(text()).toContain("46% used");
  expect(text()).toContain("Everything else on this");
  expect(text()).toContain("Alerts, Claude Code outside the board");
  expect(text()).toContain("Shares are estimates.");
  expect(document.activeElement).toBe(button("Back to plan usage"));
  expect(button("Later 5 hours").getAttribute("aria-disabled")).toBe("true");
  await tap("Later 5 hours");
  expect(asked).toEqual([[null, { limit: 5, fresh: undefined }]]);
});

test("asks again while the board still reads its logs", async () => {
  await show(() => (asked.length < 2 ? { ready: false } : answer()));
  expect(document.querySelector('[role="status"]')).not.toBeNull();
  await act(async () => { await new Promise((r) => setTimeout(r, 2_100)); });
  expect(text()).toContain("Ticket a");
});

test("a main ticket opens to its parts, and every row opens its own ticket", async () => {
  const parts = [{ id: "a", title: "Ticket a", percent: 3, working: false, own: true }, { id: "t1", title: "List the cakes", percent: 17, working: true, own: false }];
  await show(() => answer({ rows: [row("a", 20, { parts, working: true }), row("b", 5), row("c", 1, { kind: "chat", board: "flowers" })], total: 3 }));
  expect(text()).toContain("Corner bakery · 1 task · Working");
  expect(button("Ticket b").hasAttribute("aria-expanded")).toBe(false);
  await tap("Ticket a");
  expect(button("Ticket a").getAttribute("aria-expanded")).toBe("true");
  expect(opened).toEqual([]);
  await tap("Open the main ticket");
  await tap("List the cakes");
  await tap("Ticket b");
  await tap("Quick chat: Ticket c");
  expect(opened).toEqual([["ticket", "bakery", "a"], ["ticket", "bakery", "t1"], ["ticket", "bakery", "b"], ["chat", "flowers", "c"]]);
});

test("the arrows go to earlier sessions and back, and Show more asks for the next rows", async () => {
  const older = { ...NOW, id: "s2", current: false, percent: 62 };
  await show((session, o) => {
    if (!session) return answer();
    if (o.offset) return answer({ session: older, rows: [row("e", 2), row("f", 1)], total: 6, earlier: null, later: "now" });
    return answer({ session: older, rows: ["a", "b", "c", "d", "e"].map((x, i) => row(x, 9 - i)), total: 6, earlier: null, later: "now" });
  });
  await tap("Earlier 5 hours");
  expect(text()).toContain("62% used");
  expect(button("Earlier 5 hours").getAttribute("aria-disabled")).toBe("true");
  await tap("Show 1 more");
  expect(asked.at(-1)).toEqual(["s2", { offset: 5, limit: 20 }]);
  expect([...document.querySelectorAll(".plan-use-list > li > button .plan-use-title")].map((t) => t.textContent)).toEqual(["a", "b", "c", "d", "e", "f"].map((x) => `Ticket ${x}`));
  expect(button("Show")).toBeUndefined();
  await tap("Later 5 hours");
  expect(asked.at(-1)![0]).toBeNull();
  expect(text()).toContain("46% used");
});

test("nothing used yet, no session at all, and a cost that isn't known", async () => {
  await show((session) => {
    if (session === "s2") return answer({ session: null, rows: [], total: 0, rest: null, earlier: "s1" });
    if (session === "s1") return answer({ known: false, rows: [], total: 0, rest: null });
    return answer({ session: { ...NOW, percent: 0 }, rows: [], total: 0, rest: { percent: 0, kinds: [] } });
  });
  expect(text()).toContain("Nothing has used these 5 hours yet.");
  await tap("Earlier 5 hours");
  expect(text()).toContain("No 5 hours going on");
  await tap("Earlier 5 hours");
  expect(text()).toContain("isn't known yet");
  expect(text()).not.toContain("Everything else");
});

test("a failed load says so and Retry loads it; one that fails later keeps what is shown", async () => {
  let down = true;
  await show(() => {
    if (down) throw new Error("The board isn't answering.");
    return answer();
  });
  expect(document.querySelector('[role="alert"]')!.textContent).toContain("The board isn't answering.");
  down = false;
  await tap("Retry");
  expect(document.querySelector('[role="alert"]')).toBeNull();
  down = true;
  await tap("Refresh");
  expect(asked.at(-1)![1].fresh).toBe(true);
  expect(document.querySelector('[role="alert"]')).not.toBeNull();
  expect(text()).toContain("Ticket a");
});

test("a session that is no longer kept goes back to now", async () => {
  await show((session) => {
    if (session) throw Object.assign(new Error("gone"), { status: 404 });
    return answer();
  });
  await tap("Earlier 5 hours");
  expect(document.querySelector('[role="alert"]')).toBeNull();
  expect(text()).toContain("46% used");
});

test("Escape and the back arrow go one step back", async () => {
  await show(() => answer());
  await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  await tap("Back to plan usage");
  expect(backs).toBe(2);
});
