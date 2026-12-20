import { expect, test } from "bun:test";
import { needAction, needKind } from "./needMe";

test("review cards say Mark done, never Approve", () => {
  expect(needAction({ status: "review", attention: { kind: "review", label: "Ready" } })).toEqual({ label: "Mark done", done: true });
  expect(needKind({ status: "review", attention: { kind: "review", label: "Ready" } }).text).toBe("Review");
});

test("planning questions answer, failed runs say what went wrong", () => {
  expect(needAction({ status: "planning", attention: { kind: "questions", label: "3 questions" } })).toEqual({ label: "Answer questions", done: false });
  expect(needKind({ status: "planning", attention: { kind: "questions", label: "3 questions" } }).text).toBe("Planning");
  expect(needAction({ status: "in_progress", attention: { kind: "failed", label: "Failed" } }).label).toBe("See what went wrong");
  expect(needKind({ status: "in_progress", attention: { kind: "failed", label: "Failed" } })).toEqual({ text: "Failed", tone: "stop" });
  expect(needAction({ status: "in_progress", attention: { kind: "stalled", label: "Quiet" } }).label).toBe("Open");
});

test("a Review card with no wait flag still says Review and Mark done", () => {
  expect(needKind({ status: "review", attention: null }).text).toBe("Review");
  expect(needAction({ status: "review", attention: null })).toEqual({ label: "Mark done", done: true });
});
