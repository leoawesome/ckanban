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

/** Dollars as plan %: "about 9%" at the recent rate; null without a rate (then hide it, or show a limit's dollars). */
export function aboutPct(usd: number, pctPerUsd: number | null | undefined): string | null {
  const p = usdToPlanPct(usd, pctPerUsd);
  return p === null ? null : `about ${planPct(p)}`;
}

/** A limit's dollars: "$20", "$2.50". */
export const limitDollars = (usd: number): string => `$${Number.isInteger(usd) ? usd : usd.toFixed(2)}`;

/** A limit or what it used, short: "about 9% ($20)"; "$20" without a rate. */
export function pctAndDollars(usd: number, pctPerUsd: number | null | undefined): string {
  const about = aboutPct(usd, pctPerUsd);
  return about === null ? limitDollars(usd) : `${about} (${limitDollars(usd)})`;
}

/**
 * A dollar limit as people see it: "about 9% of your 5-hour window ($20)"; just "$20" when there is no rate yet.
 * Limits stay in dollars underneath (Claude's stop switch takes dollars), so the dollars always show next to them.
 */
export function limitText(usd: number, pctPerUsd: number | null | undefined): string {
  const about = aboutPct(usd, pctPerUsd);
  return about === null ? limitDollars(usd) : `${about} of your 5-hour window (${limitDollars(usd)})`;
}
