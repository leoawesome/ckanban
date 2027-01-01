import { expect, test } from "bun:test";
import type { ProviderInfo } from "../../lib/api/types/providers";
import { aiState, aiWindows, planName, usageLine, usageWarning } from "./aiSettingsText";

const now = Date.parse("2026-12-11T15:00:00");
const inHours = (h: number) => new Date(now + h * 3600_000).toISOString();
const caps = { contextPanel: false, rewind: false, branch: false, terminal: false, connections: false, usageMeter: false, artifacts: false, slashCommands: false, contextTotal: false, aside: false, browser: false, steer: false };
const codex = (over: Partial<ProviderInfo> = {}): ProviderInfo => ({
  id: "codex", name: "Codex", installed: true, signedIn: true, account: null, plan: "plus", models: [], capabilities: caps,
  usage: {
    kind: "plan", plan: "plus", warnAt: 80, windows: [
      { id: "primary", label: "5 hour", usedPercent: 42, resetsAt: inHours(3.5), warn: false, full: false },
      { id: "secondary", label: "weekly", usedPercent: 18, resetsAt: inHours(80), warn: false, full: false },
    ],
  },
  ...over,
});
const claude = (usage: unknown): ProviderInfo => ({
  id: "claude", name: "Claude", installed: true, signedIn: null, account: null, plan: "max", models: [], capabilities: caps, usage,
});

test("Codex signed in on a plan: percent of the 5 hour window and its reset", () => {
  expect(aiState(codex(), "Codex", true)).toEqual({ tone: "ok", label: "Signed in", hint: null });
  expect(usageLine(codex(), now)).toBe("ChatGPT Plus · 42% of the 5 hour limit, resets 18:30");
  expect(usageWarning(codex(), now)).toBeNull();
});

test("a window above 80% warns; a full one says its tickets wait", () => {
  const u = (p: number) => codex({ usage: { kind: "plan", plan: "pro", windows: [{ id: "primary", label: "5 hour", usedPercent: p, resetsAt: inHours(1) }] } });
  expect(aiWindows(u(85), now)[0].warn).toBe(true);
  expect(usageWarning(u(85), now)).toBe("Almost at the 5 hour limit (85%).");
  expect(usageWarning(u(100), now)).toBe("The 5 hour limit is used up: its tickets wait until it resets.");
  expect(aiWindows(u(79), now)[0].warn).toBe(false);
  expect(planName(u(10))).toBe("ChatGPT Pro");
});

test("a ChatGPT plan reads as its maker's site says it, never as the maker's id", () => {
  const plan = (p: string) => planName(codex({ usage: { kind: "plan", plan: p, windows: [] } }));
  expect(["self_serve_business_prolite", "team", "enterprise_cbp_usage_based", "prolite", "edu", "go", "free", "brand_new_tier"].map(plan)).toEqual(
    ["ChatGPT Business", "ChatGPT Business", "ChatGPT Enterprise", "ChatGPT Pro", "ChatGPT Edu", "ChatGPT Go", "ChatGPT Free", "ChatGPT plan"]);
});

test("a window whose reset has passed shows 0%", () => {
  const u = codex({ usage: { kind: "plan", windows: [{ id: "primary", label: "5 hour", usedPercent: 99, resetsAt: inHours(-1) }] } });
  expect(aiWindows(u, now)[0]).toEqual({ label: "5 hour", percent: 0, resetsAt: null, warn: false });
});

test("signed out, not installed, API key and not asked yet", () => {
  expect(aiState(codex({ signedIn: false }), "Codex", true)).toEqual({ tone: "warn", label: "Not signed in", hint: "Open Terminal, run codex login, then tap Check again." });
  expect(usageLine(codex({ signedIn: false }), now)).toBeNull();
  expect(aiWindows(codex({ signedIn: false }), now)).toEqual([]);
  expect(aiState(codex({ installed: false }), "Codex", false).label).toBe("Not installed");
  expect(aiState(null, "Codex", true).hint).toBe("Install Codex on this Mac, then tap Check again.");
  expect(usageLine(codex({ usage: { kind: "apiKey", windows: [] } }), now)).toBe("Signed in with an API key: there is no plan limit to show.");
  expect(usageLine(codex({ usage: null }), now)).toBe("ChatGPT Plus · Plan usage shows after its first run or within a few minutes.");
});

test("Claude: its kept /api/usage numbers", () => {
  const c = claude({ windows: [{ key: "five_hour", label: "5-hour", percent: 31, resetsAt: null }, { key: "seven_day_opus", label: "x", percent: 90, resetsAt: null }], fetchedAt: "" });
  expect(aiState(c, "Claude", true).label).toBe("Signed in");
  expect(usageLine(c, now)).toBe("Max plan · 31% of the 5 hour limit");
  expect(usageWarning(c, now)).toBeNull();
  expect(aiState(claude({ error: "No credentials", fetchedAt: "" }), "Claude", true).label).toBe("Installed");
});

test("each AI says how to sign in: Gemini in Antigravity, Grok and Codex in Terminal", () => {
  const off = (id: "gemini" | "grok", name: string): ProviderInfo => ({ ...codex({ signedIn: false }), id, name, usage: null });
  expect(aiState(off("gemini", "Gemini"), "Gemini", true).hint).toBe("Open Antigravity and sign in, then tap Check again.");
  expect(aiState(off("grok", "Grok"), "Grok", true).hint).toBe("Open Terminal, run grok login, then tap Check again.");
  expect(aiState(off("grok", "Grok"), "Grok", false).hint).toBe("Open a terminal, run grok login, then tap Check again.");
  expect(aiState(null, "Grok", true).hint).toBe("Install Grok on this Mac, then tap Check again.");
});

test("a full Claude says when its tickets go on", () => {
  const c = (percent: number) => claude({ windows: [{ key: "five_hour", label: "5-hour", percent, resetsAt: inHours(3) }], fetchedAt: "" });
  expect(usageWarning(c(100), now, "Claude tickets go on at 15:48.")).toBe("The 5 hour limit is used up. Claude tickets go on at 15:48.");
  expect(usageWarning(c(97), now, "Claude tickets go on at 15:48.")).toBe("Claude tickets go on at 15:48.");
  expect(usageWarning(c(100), now, "New Claude tickets wait until 17:19. Work already going goes on and can cost extra."))
    .toBe("New Claude tickets wait until 17:19. Work already going goes on and can cost extra.");
  // Nothing waits: only what is used up.
  expect(usageWarning(c(100), now, null)).toBe("The 5 hour limit is used up.");
  // Not known yet, and another AI: as before.
  expect(usageWarning(c(100), now)).toBe("The 5 hour limit is used up: its tickets wait until it resets.");
  expect(usageWarning(c(31), now, null)).toBeNull();
});
