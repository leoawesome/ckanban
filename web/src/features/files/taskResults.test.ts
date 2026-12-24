import { expect, test } from "bun:test";
import { matchUpdates, authorOf, mateOf, modelLabel, resultBadge, resultMeta, splitResults } from "./taskResults";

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
  expect(mateOf("design")).toEqual({ key: "design", name: "Designer" });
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
  expect(authorOf("2026-11-30", ticket)).toBeNull();
  expect(authorOf("2026-12-02", ticket)).toBe("sam");
  expect(authorOf("2026-12-04", ticket)).toBe("jo");
  expect(authorOf("2026-12-05", { provider: "codex" })).toBeNull();
  expect(authorOf("2026-12-05", { teammate: "jo", teammateAt: "2026-12-06" })).toBeNull();
  expect(authorOf("2026-12-05", undefined)).toBeNull();
  expect(authorOf("2026-12-05", {})).toBeNull();
});

const card = { at: "2026-12-17T12:00:00Z", ticketId: "a", title: "Check", outcome: "done", summary: "Works", report: "/a/report.md" };
const notice = { at: "2026-12-17T12:00:03Z", kind: "board", wake: "1 update from a tool ticket",
  text: '1 update from your tool tickets.\n- finished: a "Check"; outcome done; summary: Works; report: /a/report.md' };

test("only exact, unambiguous finished updates for visible results are folded", () => {
  expect(matchUpdates([card], [notice]).merged.has(notice)).toBe(true);
  expect(matchUpdates([], [notice]).merged.size).toBe(0);
  expect(matchUpdates([card, { ...card }], [notice]).merged.size).toBe(0);
  expect(matchUpdates([card], [notice, { ...notice }]).merged.size).toBe(0);
  for (const change of [{ copied: true }, { kind: "text" }, { at: "2025" }, { wake: "status refresh" },
    { text: notice.text + "\nExtra" }, { text: notice.text.replace("Works", "Other") },
    { text: notice.text.replace("a/report", "b/report") }, { text: notice.text.replace("done", "blocked") }]) {
    expect(matchUpdates([card], [{ ...notice, ...change }]).merged.size).toBe(0);
  }
});

test("ideas after the report still fold, and stay readable on the card", () => {
  const ideas = "1) Tidy the menu: it is long 2) Say why";
  const end = "; noticed but left alone: " + ideas;
  const told = { ...notice, text: notice.text + end };
  const { merged, deliveries } = matchUpdates([card], [told]);
  expect(merged.has(told)).toBe(true);
  expect(deliveries.get(card)).toEqual({ at: notice.at, wake: notice.wake, summary: "Works", ideas });
  // One of two has ideas.
  const other = { ...card, ticketId: "b" };
  const line = notice.text.split("\n")[1]!;
  const both = { ...notice, wake: "2 updates from tool tickets", text: "2 updates from your tool tickets.\n" + line + "\n" + line.replace(": a ", ": b ") + end };
  const two = matchUpdates([card, other], [both]).deliveries;
  expect([two.get(card)?.ideas, two.get(other)?.ideas]).toEqual([undefined, ideas]);
  // Any other words after the report are no ideas.
  expect(matchUpdates([card], [{ ...notice, text: notice.text + "; something else" }]).merged.size).toBe(0);
});

test("a summary that holds the words of the ideas is read as itself or not folded", () => {
  const said = "Works; report: /a/report.md; noticed but left alone: 1) Not an idea";
  const own = { ...card, summary: said };
  const text = notice.text.replace("Works", said);
  expect(matchUpdates([own], [{ ...notice, text }]).deliveries.get(own)).toEqual({ at: notice.at, wake: notice.wake, summary: said });
  expect(matchUpdates([own], [{ ...notice, text: text + "; noticed but left alone: 1) Real" }]).deliveries.get(own)?.ideas).toBe("1) Real");
  // The same line against a card that only says "Works": another run's words.
  expect(matchUpdates([card], [{ ...notice, text }]).merged.size).toBe(0);
  // A clipped summary whose end can be read two ways stays in the chat.
  const long = "a".repeat(599);
  const clipped = { ...card, summary: long + "…" };
  expect(matchUpdates([clipped], [{ ...notice, text: notice.text.replace("Works", long + said) }]).merged.size).toBe(0);
  expect(matchUpdates([clipped], [{ ...notice, text: notice.text.replace("Works", long + " more") + "; noticed but left alone: 1) Real" }]).deliveries.get(clipped))
    .toEqual({ at: notice.at, wake: notice.wake, summary: long + " more", ideas: "1) Real" });
});

test("a group update keeps all results or stays visible in full", () => {
  const other = { ...card, ticketId: "b", outcome: "needs_input", summary: "", report: null };
  const batch = { ...notice, wake: "2 updates from tickets in this group",
    text: notice.text.replace("1 update from your", "2 updates from this group's") +
      '\n- finished: b "Check"; outcome questions; summary: (none); report: no report' };
  expect(matchUpdates([card], [batch]).merged.size).toBe(0);
  expect(matchUpdates([card, other], [batch]).deliveries.size).toBe(2);
});

test("the update can carry a longer summary and a test verdict", () => {
  const summary = "a".repeat(599);
  const testCard = { ...card, kind: "test", verdict: "problem" as const, summary: summary + "…" };
  const update = { ...notice, text: notice.text.replace("done;", "done; verdict problem;").replace("Works", summary + " extra") };
  expect(matchUpdates([testCard], [update]).deliveries.get(testCard)?.summary).toBe(summary + " extra");
  expect(matchUpdates([testCard], [{ ...update, text: update.text.replace("problem", "passed") }]).merged.size).toBe(0);
});
