import { describe, expect, test } from "bun:test";
import { checksQuietLine, checksStateOf, failingChecksOf, failingChipText, failingLine, triedOutNote, type PrStatus } from "./prText";

const pr = (over: Partial<PrStatus> = {}): PrStatus => ({
  url: "https://github.com/o/r/pull/412", number: 412, state: "OPEN",
  checks: [
    { name: "test", state: "fail", url: null, at: null },
    { name: "lint", state: "fail", url: null, at: null },
    { name: "build", state: "pass", url: null, at: null },
  ],
  failing: 2, pending: 0, mergeable: "MERGEABLE", conflicts: false, mergeStateStatus: null,
  reviewDecision: null, comments: 0, fetchedAt: "2026-12-10T10:00:00Z", head: "abc", ...over,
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

describe("checksStateOf: the card's row and the ticket's bar", () => {
  const URL = "https://github.com/o/r/pull/412";
  const fix = (tries: number, sentHead: string | null = "abc") => ({ url: URL, tries, sentHead, sentAt: "2026-12-12T10:00:00Z" });
  const one = pr({ failing: 1, checks: [{ name: "test", state: "fail", url: null, at: null }] });
  const line = (over: Record<string, unknown>) => {
    const s = checksStateOf(ticket(over));
    return s && s.kind !== "retry" ? checksQuietLine(s) : s?.kind ?? null;
  };

  test("the board's own try is running: quiet line with the try number, no button", () => {
    expect(line({ pr: one, status: "in_progress", running: true, prAutoFix: fix(1) })).toBe("1 check failed. Your teammate is fixing it (try 1 of 2).");
    expect(line({ status: "in_progress", running: true, prAutoFix: fix(2) })).toBe("2 checks failed. Your teammate is fixing it (try 2 of 2).");
  });

  test("another run, a task of the feature, or the board about to send: Claude is on it", () => {
    expect(line({ pr: one, status: "in_progress", running: true })).toBe("1 check failed. Your teammate is on it.");
    expect(line({ pr: one, familyWorking: 1 })).toBe("1 check failed. Your teammate is on it.");
    expect(line({ pr: one, familyWorking: 2, prAutoFix: fix(2) })).toBe("1 check failed. Your teammate is on it.");
    // Not sent yet, or a new push since the last send: the board sends within minutes.
    expect(line({ pr: one })).toBe("1 check failed. Your teammate is on it.");
    expect(line({ pr: one, prAutoFix: fix(1, "old") })).toBe("1 check failed. Your teammate is on it.");
    // A try for an older PR doesn't count for this one.
    expect(line({ pr: one, prAutoFix: { ...fix(2), url: "https://github.com/o/r/pull/1" } })).toBe("1 check failed. Your teammate is on it.");
  });

  test("after 2 tries: the red chip, Try again and the note", () => {
    const s = checksStateOf(ticket({ pr: one, prAutoFix: fix(2) }));
    expect(s).toEqual({ kind: "retry", f: { number: 412, names: ["test"] }, triedOut: true });
    expect(failingChipText(s!.f)).toBe("1 check failed");
    expect(triedOutNote(s!.f)).toBe("Your teammate tried twice and the check still fails.");
    expect(triedOutNote({ number: 412, names: ["test", "lint"] })).toBe("Your teammate tried twice and the checks still fail.");
  });

  test("Your teammate ended without pushing a new commit: Try again without the tried-twice note", () => {
    expect(checksStateOf(ticket({ prAutoFix: fix(1) }))).toMatchObject({ kind: "retry", triedOut: false });
  });

  test("nothing when the checks pass, the PR isn't open, or the ticket is elsewhere", () => {
    expect(checksStateOf(ticket({ pr: pr({ failing: 0, checks: [] }), running: true, status: "in_progress" }))).toBeNull();
    expect(checksStateOf(ticket({ pr: pr({ failing: 0, checks: [] }), prAutoFix: fix(2) }))).toBeNull();
    expect(checksStateOf(ticket({ pr: pr({ state: "MERGED" }) }))).toBeNull();
    expect(checksStateOf({ status: "review", prUrl: null, pr: null })).toBeNull();
    expect(checksStateOf(ticket({ status: "in_progress" }))).toBeNull();
    expect(checksStateOf(ticket({ status: "done" }))).toBeNull();
  });
});
