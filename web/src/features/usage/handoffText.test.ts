import { expect, test } from "bun:test";
import { earlierLabel, handedLine, handoffChoices, handoffIntro, lostTools, switchAsk, toolsWarning, waitLabel } from "./handoffText";

const now = new Date(2026, 11, 11, 12, 0).getTime();
const at = (h: number, m = 0) => new Date(2026, 11, 11, h, m).toISOString();
const ai = (id: "claude" | "codex" | "gemini" | "grok", more: object = {}) =>
  ({ id, name: id[0].toUpperCase() + id.slice(1), ready: true, atLimit: false, resetAt: null, current: false, ...more });

test("one button per AI that is set up, in the server's order; the ticket's own and not set up ones left out", () => {
  const info = { uses: { chrome: null, connections: false }, ais: [ai("codex"), ai("claude", { current: true }), ai("gemini", { ready: false }), ai("grok", { atLimit: true, resetAt: at(18) })] };
  const c = handoffChoices(info, now);
  expect(c.map((x) => x.label)).toEqual(["Continue on Codex", "Grok · out until 18:00"]);
  expect(c.map((x) => x.disabled)).toEqual([false, true]);
  expect(handoffChoices(info, now, true)[0].label).toBe("On Codex");
  expect(handoffChoices(null)).toEqual([]);
});

test("banner words", () => {
  expect(handoffIntro("claude", at(16, 40), false, now)).toBe("Claude's limit resets at 16:40. Another AI can carry on now in a new chat that starts with a summary of the work so far. The Claude chat stays here.");
  expect(handoffIntro("claude", at(16, 40), true, now)).toBe("Resets at 16:40. Another AI can carry on now, starting with a summary. The Claude chat stays.");
  expect(waitLabel(at(16, 40), now)).toBe("Wait for 16:40");
});

test("Chrome and Connections warning only when the ticket used them", () => {
  expect(lostTools({ uses: { chrome: null, connections: false }, ais: [] })).toBeNull();
  expect(lostTools({ uses: { chrome: "used", connections: true }, ais: [] })).toBe("Claude in Chrome or Connections");
  expect(toolsWarning("Codex", "Connections").body).toContain("steps that need it");
  expect(switchAsk("claude", "codex").body).toBe("Codex can't continue Claude's chat. Start a new one with a summary? The old chat stays.");
});

test("chat hand-off lines", () => {
  expect(earlierLabel("claude", 42)).toBe("Earlier chat with Claude · 42 messages");
  expect(earlierLabel("claude", 42, true)).toBe("Earlier chat with Claude (42)");
  expect(earlierLabel("claude", null)).toBe("Earlier chat with Claude");
  const h = { from: "claude" as const, to: "codex" as const, at: at(14, 5), reason: "limit" };
  expect(handedLine(h, false, now)).toBe("Handed off to Codex at 14:05 (Claude's limit)");
  expect(handedLine({ ...h, reason: "choice" }, false, now)).toBe("Handed off to Codex at 14:05");
  expect(handedLine(h, true, now)).toBe("Handed off to Codex, 14:05");
});
