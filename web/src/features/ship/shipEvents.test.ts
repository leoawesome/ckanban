import { expect, test } from "bun:test";
import { emitShip, landedLine, mergeShips, onShip, shipChanges, shipPlan, type ShipEvent, type ShipTicket } from "./shipEvents";

const t = (id: string, status: ShipTicket["status"], extra: Partial<ShipTicket> = {}): ShipTicket =>
  ({ id, status, order: 1, ...(extra.main ? { familyCard: { tools: 2 } } : {}), ...extra });

test("first load and reconnect (prev null) count nothing", () => {
  const r = shipChanges(null, [t("a", "done"), t("b", "review")]);
  expect(r.shipped).toEqual([]);
  expect([...r.next]).toEqual([["a", true], ["b", false]]);
});

test("a card that reaches Done ships; a feature also lands", () => {
  const prev = shipChanges(null, [t("a", "review"), t("f", "in_progress", { main: true }), t("x", "done")]).next;
  const r = shipChanges(prev, [t("a", "done"), t("f", "done", { main: true }), t("x", "done")]);
  expect(r.shipped).toEqual(["a", "f"]);
  expect(r.landed).toEqual(["f"]);
});

test("a main ticket without tasks or a status is a plain ticket: it ships but doesn't land", () => {
  const prev = shipChanges(null, [t("p", "review", { main: true, familyCard: null }), t("s", "review", { main: true, familyCard: null, statusAt: "2026-12-14T10:00:00Z" })]).next;
  const r = shipChanges(prev, [t("p", "done", { main: true, familyCard: null }), t("s", "done", { main: true, familyCard: null, statusAt: "2026-12-14T10:00:00Z" })]);
  expect(r.shipped).toEqual(["p", "s"]);
  expect(r.landed).toEqual(["s"]);
});

test("the user's own moves count (no own filter, unlike the finished sound)", () => {
  const prev = shipChanges(null, [t("a", "review")]).next;
  expect(shipChanges(prev, [t("a", "done")]).shipped).toEqual(["a"]);
});

test("unseen tickets (a Done page loading in, another board) and already-done ones are skipped", () => {
  const prev = shipChanges(null, [t("a", "review")]).next;
  const r = shipChanges(prev, [t("a", "review"), t("old", "done"), t("new", "done", { main: true })]);
  expect(r.shipped).toEqual([]);
  expect(r.landed).toEqual([]);
});

test("a run that ends with outcome done in Review is not a ship: only reaching Done is", () => {
  const prev = shipChanges(null, [t("a", "in_progress", { running: true })]).next;
  expect(shipChanges(prev, [t("a", "review")]).shipped).toEqual([]);
});

test("a feature in Done whose steps still run waits in In Progress, and lands when they stop", () => {
  const prev = shipChanges(null, [t("f", "review", { main: true })]).next;
  const busy = shipChanges(prev, [t("f", "done", { main: true, stepsRunning: 1 })]);
  expect(busy.shipped).toEqual([]);
  const after = shipChanges(busy.next, [t("f", "done", { main: true, stepsRunning: 0 })]);
  expect(after.landed).toEqual(["f"]);
});

test("moving back out of Done and in again ships again", () => {
  let prev = shipChanges(null, [t("a", "done")]).next;
  prev = shipChanges(prev, [t("a", "review")]).next;
  expect(shipChanges(prev, [t("a", "done")]).shipped).toEqual(["a"]);
});

test("several at once: one toast with the count and at most one banner", () => {
  expect(shipPlan({ shipped: ["a", "b", "c"], landed: [] })).toEqual({ toast: ["a", "b", "c"], banner: null });
  expect(shipPlan({ shipped: ["a"], landed: [] })).toEqual({ toast: ["a"], banner: null });
  expect(shipPlan({ shipped: ["f", "a", "g"], landed: ["f", "g"] })).toEqual({ toast: ["a"], banner: { id: "f", more: 1 } });
  expect(shipPlan({ shipped: ["f"], landed: ["f"] })).toEqual({ toast: null, banner: { id: "f", more: 0 } });
});

test("the user's own single move has its own Shipped toast with Undo: no second toast", () => {
  const own = (id: string) => id === "a";
  expect(shipPlan({ shipped: ["a"], landed: [] }, own).toast).toBeNull();
  expect(shipPlan({ shipped: ["a", "b"], landed: [] }, own).toast).toEqual(["a", "b"]);
});

test("moments gathered while hidden merge into one, not live", () => {
  const a: ShipEvent = { board: "k", shipped: ["a"], landed: [], live: true };
  const b: ShipEvent = { board: "k", shipped: ["f", "a"], landed: ["f"], live: true };
  expect(mergeShips(null, a)).toEqual({ ...a, live: false });
  expect(mergeShips(mergeShips(null, a), b)).toEqual({ board: "k", shipped: ["a", "f"], landed: ["f"], live: false });
  // Another board starts over.
  expect(mergeShips(a, { ...b, board: "other" }).board).toBe("other");
});

test("the banner line says tasks and days from what the page holds", () => {
  const now = Date.parse("2026-12-14T12:00:00Z");
  expect(landedLine({ createdAt: "2026-12-12T10:00:00Z", familyCard: { tools: 6, tasks: 5 } }, now)).toBe("5 tasks · 2 days");
  expect(landedLine({ createdAt: "2026-12-14T10:00:00Z", familyCard: { tools: 1 } }, now)).toBe("1 task · under a day");
  expect(landedLine({ createdAt: "2026-12-13T11:00:00Z" }, now)).toBe("1 day");
  expect(landedLine({}, now)).toBe("");
});

test("onShip hears emitted moments until unsubscribed", () => {
  const seen: ShipEvent[] = [];
  const off = onShip((e) => seen.push(e));
  const e: ShipEvent = { board: "k", shipped: ["a"], landed: [], live: true };
  emitShip(e);
  off();
  emitShip(e);
  expect(seen).toEqual([e]);
});
