import { describe, expect, test } from "bun:test";
import { failingChecksOf, failingChipText, failingLine, type PrStatus } from "./prText";

const pr = (over: Partial<PrStatus> = {}): PrStatus => ({
  url: "https://github.com/o/r/pull/412", number: 412, state: "OPEN",
  checks: [
    { name: "test", state: "fail", url: null, at: null },
    { name: "lint", state: "fail", url: null, at: null },
    { name: "build", state: "pass", url: null, at: null },
  ],
  failing: 2, pending: 0, mergeable: "MERGEABLE", conflicts: false, mergeStateStatus: null,
  reviewDecision: null, comments: 0, fetchedAt: "2026-12-10T10:00:00Z", ...over,
});
const ticket = (over: Record<string, unknown> = {}) => ({ status: "review", prUrl: "https://github.com/o/r/pull/412", pr: pr(), ...over });

describe("failingChecksOf", () => {
  test("a Review ticket with failed checks gets Fix it", () => {
    expect(failingChecksOf(ticket())).toEqual({ number: 412, names: ["test", "lint"] });
  });
  test("nothing without a PR (no git or GitHub)", () => {
    expect(failingChecksOf({ status: "review", prUrl: null, pr: null })).toBeNull();
  });
  test("nothing outside Review, while running, when green, closed or for an old PR", () => {
    expect(failingChecksOf(ticket({ status: "in_progress" }))).toBeNull();
    expect(failingChecksOf(ticket({ running: true }))).toBeNull();
    expect(failingChecksOf(ticket({ pr: pr({ failing: 0, checks: [] }) }))).toBeNull();
    expect(failingChecksOf(ticket({ pr: pr({ state: "MERGED" }) }))).toBeNull();
    expect(failingChecksOf(ticket({ prUrl: "https://github.com/o/r/pull/500" }))).toBeNull();
  });
});

describe("failing text", () => {
  test("chip and bar", () => {
    expect(failingChipText({ number: 1, names: ["test"] })).toBe("1 check failed");
    expect(failingLine({ number: 412, names: ["test", "lint"] })).toBe("2 checks failed on PR #412: test, lint");
    expect(failingLine({ number: null, names: [] })).toBe("1 check failed");
  });
});
