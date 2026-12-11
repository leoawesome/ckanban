import { expect, test } from "bun:test";
import { limitAi, limitHint, limitLabel, pausedLine } from "./limitText";

const at = new Date(2026, 11, 11, 14, 30).toISOString();
const now = new Date(2026, 11, 11, 12, 0).getTime();
const base = { status: "review", outcome: "limit" };

test("Claude's limit words stay as they were", () => {
  const t = { ...base, limit: { resetAt: at, auto: true } };
  expect(limitAi(t)).toBe("claude");
  expect(limitLabel(t, now)).toBe("Limit hit · continues at 14:30");
  expect(limitHint({ ...base, limit: null })).toBe("A “continue” is on its way to Claude.");
  expect(pausedLine({ resumeAt: at, auto: true }, now)).toBe("Hit the usage limit, resumes at 14:30");
});

test("another AI's limit names it, from the limit or else the ticket's AI", () => {
  const codex = { ...base, limit: { resetAt: at, auto: false, provider: "codex" as const } };
  expect(limitLabel(codex, now)).toBe("Codex limit hit · resets 14:30");
  expect(limitHint(codex, now)).toBe("Auto-continue is off for this ticket. Codex's limit resets at 14:30.");
  expect(limitHint({ ...base, limit: { resetAt: at, auto: true, provider: "grok" as const } }, now)).toContain("sends “continue” to Grok once");
  expect(limitHint({ ...base, conversationProvider: "gemini" as const, limit: null })).toBe("A “continue” is on its way to Gemini.");
  expect(pausedLine({ resumeAt: null, auto: true }, now, "codex")).toBe("Hit Codex's usage limit");
});
