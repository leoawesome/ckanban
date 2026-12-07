// Plan % and dollar formatters every screen shares (the board shows plan % in place of dollars; dollars remain only
// in the Usage tab's fold and next to limits). Plain helpers: no React, no DOM.
import type { PlanUsed, PlanWindowKind } from "./api/types/usage";

/**
 * Plan %: whole numbers from 10% ("42%"), one decimal below ("6.5%", "6%" when the decimal is 0), "<0.1%" for tiny
 * amounts above zero, "0%" for none and "–" when unknown.
 */
export function planPct(p: number | null | undefined): string {
  if (p === null || p === undefined || !Number.isFinite(p)) return "–";
  if (p <= 0) return "0%";
  if (p < 0.1) return "<0.1%";
  if (p >= 9.95) return `${Math.round(p)}%`;
  return `${p.toFixed(1).replace(/\.0$/, "")}%`;
}

/** Dollars where they remain: "$4.12", "<$0.01" for tiny amounts, "$0.00" for none, "–" when unknown. */
export function dollars(usd: number | null | undefined): string {
  if (usd === null || usd === undefined || !Number.isFinite(usd)) return "–";
  if (usd > 0 && usd < 0.01) return "<$0.01";
  return `$${usd.toFixed(2)}`;
}

/** One window's number from a `PlanUsed` (Claude's plan unless another is named); null when unknown or missing. */
export function planOf(p: PlanUsed | null | undefined, kind: PlanWindowKind, plan = "claude"): number | null {
  const v = p?.[plan]?.[kind];
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/**
 * A dollar limit as plan %: "about X% of your 5-hour window", from GET /api/plan's `pctPerUsd`. Null when there is no
 * rate yet: show the dollars then.
 */
export function usdToPlanPct(usd: number, pctPerUsd: number | null | undefined): number | null {
  if (pctPerUsd === null || pctPerUsd === undefined || !Number.isFinite(pctPerUsd) || !Number.isFinite(usd)) return null;
  return usd * pctPerUsd;
}
