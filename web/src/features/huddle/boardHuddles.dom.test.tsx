import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, test } from "bun:test";
import type { BusEvent, Huddle } from "../../lib/api";

GlobalRegistrator.register({ url: "http://localhost/" });
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
afterAll(() => GlobalRegistrator.unregister());

const requests: { slug: string; open: boolean; finish: (rows?: Huddle[]) => void }[] = [];
const events = new Set<(event: BusEvent) => void>();
const reconnects = new Set<() => void>();
const original = { ...await import("../../lib/api") };
mock.module("../../lib/api", () => ({
  ...original,
  api: {
    boardHuddles: (slug: string, open: boolean) => new Promise<Huddle[]>((resolve, reject) =>
      requests.push({ slug, open, finish: rows => rows ? resolve(rows) : reject(Error("offline")) })),
    planTotals: async () => null,
  },
  subscribe(fn: (e: BusEvent) => void) { events.add(fn); return () => events.delete(fn); },
  onReconnect(fn: () => void) { reconnects.add(fn); return () => reconnects.delete(fn); },
}));
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { useAllHuddles, useBoardHuddles } = await import("./huddle");
const { HuddleList } = await import("./HuddleList");
const closed = Array.from({ length: 40 }, (_, i) => ({
  id: String(i), hostTicket: "t" + i, hostTitle: "Meeting " + i, status: "closed", participants: [],
  updatedAt: new Date(1700000000000 - i * 1000).toISOString(), createdAt: new Date().toISOString(),
} as Huddle));
let root: ReturnType<typeof createRoot> | undefined;
let latest: Huddle[];
function Board({ slug, show }: { slug: string; show: boolean }) {
  const board = useBoardHuddles(slug);
  latest = board.huddles;
  useAllHuddles(show, board.history.load);
  return createElement(HuddleList, board);
}
async function render(show = true, slug = "a") {
  root ??= createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root!.render(createElement(Board, { slug, show })));

}
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  requests.length = 0;
});
const finish = (i: number, rows?: Huddle[]) => act(async () => requests[i]!.finish(rows));
const reconnect = () => act(async () => reconnects.forEach(fn => fn()));
const retry = () => act(async () => document.querySelector<HTMLButtonElement>('[role=alert] button')!.click());
const titles = () => [...document.querySelectorAll(".hr-title")].map(el => el.textContent!.trim());

test.each([true, false])("recent meetings survive both request orders (history first %s)", async first => {
  await render(false);
  expect(requests.map(r => r.open)).toEqual([true]);
  await render();
  await render(false);
  await render();
  expect(requests.map(r => r.open)).toEqual([true, false]);
  if (first) await finish(1, closed);
  await finish(0, []);
  if (!first) await finish(1, closed);
  expect(titles()).toEqual(closed.slice(0, 20).map(h => h.hostTitle));
});

test("only successful history can be empty, Retry recovers, failed refresh keeps rows", async () => {
  await render();
  await finish(0, []);
  expect(document.body.textContent).not.toContain("No huddles");
  await finish(1);
  await retry();
  await finish(2);
  await retry();
  await finish(3, closed);
  expect(document.querySelector("[role=alert]")).toBeNull();
  await reconnect();
  await finish(4);
  expect(titles()).toHaveLength(20);
  await retry();
  await finish(5, []);
  expect(document.body.textContent).toContain("No huddles");
});

test("board changes and reconnect discard stale successes and failures", async () => {
  await render();
  await reconnect();
  await render(true, "b");
  await reconnect();
  expect(requests.map(r => [r.slug, r.open])).toEqual([["a",true],["a",false],["a",false],["b",true],["b",false],["b",false]]);
  await finish(5, closed.slice(39));
  await finish(2, closed);
  await finish(4);
  await finish(3, []);
  expect(titles()).toEqual(["Meeting 39"]);
  expect(document.querySelector("[role=alert]")).toBeNull();
});

test("live updates during history loading win over older rows", async () => {
  await render();
  const huddle = { ...closed[0]!, status: "live" as const, hostTitle: "Still live" };
  await act(async () => events.forEach(fn => fn({ type: "huddle.updated", profile: "a", huddle })));
  await finish(1, closed);
  expect(titles()[0]).toBe("Still live");
  expect(titles()).toHaveLength(21);
});

test("activity arriving before its meeting is applied to the snapshot", async () => {
  await render();
  const h = { ...closed[0]!, participants: [{ handle: "sam", kind: "human" }] } as Huddle;
  await act(async () => events.forEach(fn => fn({
    type: "huddle.activity", profile: "a", huddleId: h.id, handle: "sam", lastActivity: h.updatedAt, liveCostUsd: 2,
  })));
  await finish(1, [h]);
  expect(latest[0]!.participants[0]!.liveCostUsd).toBe(2);
});
