// A look's move (kit 3) does what a drag on the board does, for Backlog tickets only (lookMove.ts).
import { describe, expect, test } from "bun:test";
import type { Status } from "../board/columns";
import { planLookMove } from "./lookMove";

const t = (id: string, status: Status, order: number, more: Record<string, unknown> = {}) => ({ id, status, order, ...more });
const board = [t("a", "backlog", 1), t("b", "backlog", 2), t("c", "backlog", 3), t("p", "planning", 4), t("q", "ready", 7), t("r", "review", 1)];

describe("a look's move", () => {
  test("reorders the Backlog: above `before`, or to the end", () => {
    expect(planLookMove({ id: "c", to: "backlog", before: "a" }, board)).toEqual({ id: "c", status: "backlog", order: 0 });
    expect(planLookMove({ id: "a", to: "backlog", before: "c" }, board)).toEqual({ id: "a", status: "backlog", order: 2.5 });
    expect(planLookMove({ id: "a", to: "backlog", before: null }, board)).toEqual({ id: "a", status: "backlog", order: 4 });
  });
  test("joins the end of Planning or Queued, as a drop on the column", () => {
    expect(planLookMove({ id: "b", to: "planning", before: null }, board)).toEqual({ id: "b", status: "planning", order: 5 });
    expect(planLookMove({ id: "b", to: "ready", before: "a" }, board)).toEqual({ id: "b", status: "ready", order: 8 });
  });
  test("a pinned card keeps the top of the unpinned ones; a drop onto its own place does nothing", () => {
    const pins = [t("x", "backlog", 9, { pinnedAt: "2026-12-15T00:00:00Z" }), ...board];
    expect(planLookMove({ id: "c", to: "backlog", before: "x" }, pins)).toEqual({ id: "c", status: "backlog", order: 0 });
    expect(planLookMove({ id: "x", to: "backlog", before: "a" }, pins)).toBeNull();
    expect(planLookMove({ id: "b", to: "backlog", before: "c" }, board)).toBeNull();
  });
  test("refuses cards outside Backlog, other columns and a `before` outside Backlog", () => {
    expect(planLookMove({ id: "r", to: "planning", before: null }, board)).toBeNull();
    expect(planLookMove({ id: "p", to: "ready", before: null }, board)).toBeNull();
    expect(planLookMove({ id: "a", to: "done" as never, before: null }, board)).toBeNull();
    expect(planLookMove({ id: "a", to: "backlog", before: "p" }, board)).toBeNull();
    expect(planLookMove({ id: "zz", to: "ready", before: null }, board)).toBeNull();
    // A parked feature whose own step runs shows In progress on the board, so it isn't on the shelf.
    const busy = [t("f", "backlog", 1, { main: true, stepsRunning: 1 })];
    expect(planLookMove({ id: "f", to: "ready", before: null }, busy)).toBeNull();
    // A task the board doesn't show (a tool ticket without showOnBoard) can't be moved, nor be a `before`.
    const hidden = [...board, t("h", "backlog", 0, { tool: true })];
    expect(planLookMove({ id: "h", to: "ready", before: null }, hidden)).toBeNull();
    expect(planLookMove({ id: "a", to: "backlog", before: "h" }, hidden)).toBeNull();
  });
});
