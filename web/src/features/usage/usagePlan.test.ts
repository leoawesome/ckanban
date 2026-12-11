import { expect, test } from "bun:test";
import { noPlanText, ticketPlan, usageChipText, usageChipTitle, usagePlanOf } from "./UsagePanel";
import type { TicketUsage } from "./usage";

const usage = (plans: TicketUsage["plans"]): TicketUsage => ({
  runs: [{ run: 1, kind: "work", startedAt: "2026-12-11T10:00:00Z", model: null, tokens: 0, costUsd: 0, pct5h: null }],
  plans, totals: { costUsd: 0, tokens: 0, pctCurrentWindow: null, pctLifetime: null }, window: null, windowError: null,
});
const claude = { now: null, total: 6, helpers: 0, window: null, pctPerUsd: null };

test("a Codex ticket shows Codex's own plan share, Claude's stays Claude's", () => {
  const u = usage({ claude: { fiveHour: claude, week: { ...claude, total: 1.2 } }, codex: { fiveHour: { total: 2 }, week: { total: 0 } } });
  expect(usageChipText(u)).toBe("6% of 5-hour · 1.2% of week");
  expect(usageChipText(u, "codex")).toBe("2% of Codex 5-hour · 0% of week");
  expect(ticketPlan(u, "fiveHour", "codex")).toBe(2);
  expect(usageChipTitle(u, "codex")).toContain("Codex's own plan reports");
});

test("a Codex ticket with no plan report yet has no chip", () => {
  const u = usage({ claude: { fiveHour: claude, week: claude } });
  expect(usageChipText(u, "codex")).toBeNull();
  expect(usageChipTitle(u, "codex")).toBe("Codex hasn't reported its plan during this ticket's runs yet.");
});

test("Gemini and Grok say plainly they don't report plan usage", () => {
  expect(usagePlanOf("gemini")).toBeNull();
  expect(usageChipText(usage(undefined), "grok")).toBe("Not reported by Grok");
  expect(noPlanText("gemini")).toBe("Gemini doesn't report plan usage to the board yet.");
});
