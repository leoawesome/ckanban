import { expect, test } from "bun:test";
import { byDay, lookLine, rowText, type Look, type LookRow } from "./lookText";

const look: Look = { enabled: true, mode: "act", cadence: "1h", when: "all", where: "home", instructions: "" };

test("the line under Look around says what it may do, how often and when next, or Off", () => {
  const next = new Date();
  next.setHours(23, 59, 0, 0);
  expect(lookLine({ ...look, next: next.toISOString() })).toBe("Decides and does · Every hour · Next 23:59");
  expect(lookLine({ ...look, mode: "suggest", cadence: "day", running: true })).toBe("Only suggests · Every day at 8:00 · Looking around…");
  expect(lookLine({ ...look, problem: "It has no home board any more." })).toContain("no home board");
  expect(lookLine({ ...look, enabled: false, next: null })).toBe("Off");
});

test("a round's cost is said, and a skipped one used no AI", () => {
  const row: LookRow = { at: "", kind: "did", title: "Started a ticket", text: "It was ready.", costUsd: 0.7 };
  expect(rowText(row)).toBe("It was ready. $0.70");
  expect(rowText({ ...row, kind: "skipped", text: "Nothing changed.", costUsd: undefined })).toBe("Nothing changed. No AI used.");
});

test("rounds stand under their day, newest first", () => {
  const now = new Date(2027, 0, 5, 12), at = (d: number, h: number) => ({ at: new Date(2027, 0, d, h).toISOString(), kind: "nothing", title: String(h) }) as LookRow;
  expect(byDay([at(5, 10), at(5, 9), at(4, 22), at(2, 8)], now).map((d) => [d.day, d.rows.length])).toEqual([["Today", 2], ["Yesterday", 1], ["Saturday 2 January 2027", 1]]);
});
