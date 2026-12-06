import { expect, test } from "bun:test";
import { dockShown, needsYou } from "./stripRules";

test("an open questions form makes Claude need you, with the count", () => {
  expect(needsYou({ busy: false, openQuestions: 2, att: null })).toEqual({ detail: "2 questions for you", to: "form" });
  expect(needsYou({ busy: false, openQuestions: 1, att: { kind: "questions", label: "Answer 1 question" } })?.detail).toBe("1 question for you");
});

test("Claude asking in words, keys or a service, or a blocked run needs you", () => {
  expect(needsYou({ busy: false, openQuestions: null, att: { kind: "questions", label: "Answer Claude" } }))
    .toEqual({ detail: "It asked you something", to: "chat" });
  expect(needsYou({ busy: false, openQuestions: null, att: { kind: "questions", label: "Add keys" } })?.detail).toBe("Add keys");
  expect(needsYou({ busy: false, openQuestions: null, att: { kind: "blocked", label: "Blocked" } })?.to).toBe("chat");
  expect(needsYou({ busy: false, openQuestions: null, att: { kind: "blocked", label: "Stopped at $5.00 cap" } })?.detail).toBe("Stopped at $5.00 cap");
});

test("nothing while Claude works, for other waits, or for a task's wait on its main ticket", () => {
  expect(needsYou({ busy: true, openQuestions: 2, att: { kind: "questions", label: "Answer Claude" } })).toBeNull();
  expect(needsYou({ busy: false, openQuestions: null, att: { kind: "review", label: "Review" } })).toBeNull();
  expect(needsYou({ busy: false, openQuestions: null, att: { kind: "blocked", label: "Plan stuck" } })).toBeNull();
  expect(needsYou({ busy: false, openQuestions: null, att: { kind: "failed", label: "Run failed" } })).toBeNull();
  expect(needsYou({ busy: false, openQuestions: null, att: { kind: "questions", label: "Answer Claude", step: "questions" } })).toBeNull();
  expect(needsYou({ busy: false, openQuestions: null, att: null })).toBeNull();
});

test("the fox row docks only while Claude works and its live line is out of view", () => {
  expect(dockShown({ working: true, hasLiveLine: true, liveInView: false })).toBe(true);
  expect(dockShown({ working: true, hasLiveLine: true, liveInView: true })).toBe(false);
  expect(dockShown({ working: false, hasLiveLine: true, liveInView: false })).toBe(false);
  expect(dockShown({ working: true, hasLiveLine: false, liveInView: false })).toBe(false);
});
