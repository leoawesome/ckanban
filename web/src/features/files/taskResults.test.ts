import { expect, test } from "bun:test";
import { authorOf, mateOf, modelLabel, resultBadge, resultMeta, splitResults } from "./taskResults";

test("good results go in the team message; problems are red, questions amber", () => {
  expect(resultBadge({ outcome: "done" })).toEqual({ text: "Done", tone: "done" });
  expect(resultBadge({ outcome: "done", kind: "test", verdict: "passed" })).toEqual({ text: "Passed", tone: "done" });
  expect(resultBadge({ outcome: "done", kind: "test", verdict: "problem" })).toEqual({ text: "Found a problem", tone: "fail" });
  expect(resultBadge({ outcome: "needs_input" })).toEqual({ text: "Has a question", tone: "ask" });
  expect(resultBadge({ outcome: "blocked" }).tone).toBe("fail");
  expect(resultBadge({ outcome: "limit" }).text).toBe("Hit the limit");
  expect(resultBadge({ outcome: "error" }).text).toBe("Failed");
});

test("splitResults keeps the order inside each part", () => {
  const rs = [
    { id: 1, outcome: "done" }, { id: 2, outcome: "blocked" }, { id: 3, outcome: "done", kind: "test", verdict: "passed" as const },
    { id: 4, outcome: "needs_input" },
  ];
  const { good, attention } = splitResults(rs);
  expect(good.map((r) => r.id)).toEqual([1, 3]);
  expect(attention.map((r) => r.id)).toEqual([2, 4]);
});

test("each task kind is a teammate; anything else is a grey Task", () => {
  expect(mateOf("build")).toEqual({ key: "build", name: "Builder" });
  expect(mateOf("test").name).toBe("Tester");
  expect(mateOf("review").name).toBe("Reviewer");
  expect(mateOf("explore").name).toBe("Explorer");
  expect(mateOf("fix").name).toBe("Fixer");
  expect(mateOf("chore")).toEqual({ key: "task", name: "Task" });
  expect(mateOf(null)).toEqual({ key: "task", name: "Task" });
  expect(mateOf("toString")).toEqual({ key: "task", name: "Task" });
});

test("the meta line names the teammate, the model, the cost and the folder files", () => {
  expect(resultMeta({ model: "claude-opus-5-5", costUsd: 4.02, folderFiles: 3 }, "Builder", 0.5))
    .toBe(`Builder · ${modelLabel("claude-opus-5-5")} · about 2% · Changed 3 files in your folder`);
  expect(resultMeta({ model: null, costUsd: 4.02, folderFiles: 0 })).toBe("");
  expect(resultMeta({ model: null, costUsd: 0, folderFiles: 1 })).toBe("Changed 1 file in your folder");
  expect(resultMeta({})).toBe("");
});

test("q9dk shows @codex as Tester and keeps the problem warning", () => {
  const result = { kind: "test", outcome: "done", verdict: "problem" } as const;
  expect(authorOf("2026-12-17T16:16:26.211Z", { teammate: "codex", provider: "codex" })).toBe("codex");
  expect(mateOf(result.kind).name).toBe("Tester");
  expect(resultBadge(result).tone).toBe("fail");
});

test("result credits the person at the desk then, including same-AI handoffs", () => {
  const ticket = { teammate: "jo", provider: "codex", earlierSessions: [
    { handoff: { at: "2026-12-01", from: "claude" } },
    { handoff: { at: "2026-12-04", from: "codex", fromTeammate: "sam" } },
  ] };
  expect(authorOf("2026-11-30", ticket)).toBe("claude");
  expect(authorOf("2026-12-02", ticket)).toBe("sam");
  expect(authorOf("2026-12-04", ticket)).toBe("jo");
  expect(authorOf("2026-12-05", { provider: "codex" })).toBe("codex");
  expect(authorOf("2026-12-05", { teammate: "jo", teammateAt: "2026-12-06" })).toBeNull();
  expect(authorOf("2026-12-05", undefined)).toBeNull();
  expect(authorOf("2026-12-05", {})).toBeNull();
});
