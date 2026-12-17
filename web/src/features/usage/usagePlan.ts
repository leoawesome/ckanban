// A ticket's plan share as its chip, tab count and Usage tab show it: Claude's, Codex's own plan reports, or the
// plain reason for an AI with none. Plain helpers (no React), so tests can import them.
import type { PlanShareDetail, PlanWindowKind } from "../../lib/api/types/usage";
import { machine } from "../../lib/host";
import { AI_NAMES, type ProviderId } from "../../lib/models";
import { planPct } from "../../lib/plan";
import type { TicketUsage } from "./usage";

/** Whose plan numbers a ticket's usage spots show: Claude's, Codex's own plan reports, or none (Gemini and Grok don't
 *  report plan usage to the board yet). */
export type UsagePlan = "claude" | "codex" | null;
export const usagePlanOf = (ai: ProviderId): UsagePlan => (ai === "claude" ? "claude" : ai === "codex" ? "codex" : null);

/** The reason an AI's tickets show no plan usage, in plain words. */
export const noPlanText = (ai: ProviderId): string => `${AI_NAMES[ai]} doesn't report plan usage to the board yet.`;

/** The ticket's share of one plan window kind (its 5-hour or weekly detail); null from an older server, or for Codex
 *  when no run reported its plan. Codex has only the total (its own reports know nothing of "now" or helpers). */
export const detail = (u: TicketUsage, kind: PlanWindowKind, plan: "claude" | "codex" = "claude"): PlanShareDetail | null => {
  if (plan === "claude") return u.plans?.claude[kind] ?? null;
  const c = u.plans?.codex?.[kind];
  return c ? { now: null, total: c.total, helpers: 0, window: null, pctPerUsd: null } : null;
};

/** Its share of the plan, all its windows added up (helpers included); null while unknown. */
export const ticketPlan = (u: TicketUsage, kind: PlanWindowKind, plan: "claude" | "codex" = "claude"): number | null => detail(u, kind, plan)?.total ?? null;

/** Why a Codex % is missing. */
export const CODEX_MISSING = "Codex hasn't reported its plan during this ticket's runs yet.";

/** Why a % is missing, for tooltips. */
export function missingPctReason(u: TicketUsage): string {
  return u.windowError
    ? `No plan numbers yet: ${u.windowError}`
    : "No plan numbers for when this ticket ran yet. The board checks your plan every few minutes while tickets work.";
}

/** The ticket header chip and the phone sheet's row: "6% of 5-hour · 1.2% of week" (Codex: "2% of Codex 5-hour ·
 *  0% of week" or "1% of Codex week"); "Not reported by Gemini" for an AI with no plan numbers; null while both are unknown. */
export function usageChipText(u: TicketUsage, ai: ProviderId = "claude"): string | null {
  const plan = usagePlanOf(ai);
  if (!plan) return `Not reported by ${AI_NAMES[ai]}`;
  const five = ticketPlan(u, "fiveHour", plan);
  const week = ticketPlan(u, "week", plan);
  if (five === null && week === null) return null;
  if (plan === "codex" && five === null) return `${planPct(week)} of Codex week`;
  return `${planPct(five)} of ${plan === "codex" ? "Codex " : ""}5-hour · ${planPct(week)} of week`;
}

/** The chip's hover: the same in plain words. */
export function usageChipTitle(u: TicketUsage, ai: ProviderId = "claude"): string {
  const plan = usagePlanOf(ai);
  if (!plan) return `${noPlanText(ai)} Open the Usage tab for its runs.`;
  const five = ticketPlan(u, "fiveHour", plan);
  const week = ticketPlan(u, "week", plan);
  if (plan === "codex") {
    if (five === null && week === null) return CODEX_MISSING;
    const share = five === null
      ? `${planPct(week)} of your Codex weekly window`
      : `${planPct(five)} of your Codex 5-hour window and ${planPct(week)} of its weekly window`;
    return `This ticket used about ${share}, from Codex's own plan reports. Open the Usage tab for each run.`;
  }
  if (five === null && week === null) return missingPctReason(u);
  return `This ticket used ${planPct(five)} of your 5-hour plan window and ${planPct(week)} of your weekly plan, huddles included. Estimated from this ${machine()}'s Claude Code activity. Open the Usage tab for each run.`;
}
