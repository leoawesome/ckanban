import { shareSid } from "../lib/shareMode";
import { useSyncExternalStore } from "react";
import { api, onReconnect, subscribe, type PlanTotals } from "../lib/api";
import { planPct, usdToPlanPct } from "../lib/plan";

/**
 * The plan's own totals (GET /api/plan: 5-hour and weekly %, each window's % per dollar, tickets working), shared by
 * the header pill, the phone Menu and the chat's run footers. One copy for the page: the first screen that
 * needs it loads it, then it refreshes as tickets and huddles change (at most once a minute: the server reads it from
 * memory, its own plan check runs every 10 minutes), every 5 minutes, and after the live connection comes back.
 */
const THROTTLE_MS = 60_000;
const EVERY_MS = 5 * 60_000;

let current: PlanTotals | null = null;
const listeners = new Set<() => void>();
let stop: (() => void) | null = null;
let last = 0;
let timer: ReturnType<typeof setTimeout> | null = null;

function load(): void {
  last = Date.now();
  // The owner's plan isn't shown on a shared ticket's page, and its address doesn't answer this.
  if (shareSid()) return;
  api.planTotals()
    .then((p) => {
      current = p;
      listeners.forEach((l) => l());
    })
    // Keep the numbers already shown when the board server can't be reached.
    .catch(() => {});
}

/** Ask again now (the pill's Refresh), or soon when it was asked less than a minute ago. */
export function refreshPlanTotals(now = false): void {
  if (now) return load();
  if (timer) return;
  timer = setTimeout(() => {
    timer = null;
    load();
  }, Math.max(0, last + THROTTLE_MS - Date.now()));
}

function start(): () => void {
  load();
  const offBus = subscribe((e) => {
    if (e.type === "ticket.updated" || e.type === "huddle.updated") refreshPlanTotals();
  });
  const offRe = onReconnect(() => refreshPlanTotals(true));
  const every = setInterval(load, EVERY_MS);
  return () => {
    offBus();
    offRe();
    clearInterval(every);
    if (timer) clearTimeout(timer);
    timer = null;
  };
}

function listen(l: () => void): () => void {
  listeners.add(l);
  if (!stop) stop = start();
  return () => {
    listeners.delete(l);
    if (!listeners.size && stop) {
      stop();
      stop = null;
    }
  };
}

/** The plan's totals; null until the first answer. */
export function usePlanTotals(): PlanTotals | null {
  return useSyncExternalStore(listen, () => current, () => null);
}

/**
 * Dollars at pay-as-you-go prices as plan %, for the chat's run lines: "≈ 0.8% of 5-hour window", at the recent rate of the
 * 5-hour window. Null while there is no rate yet (show nothing then: dollars stay out of these screens).
 */
export function useUsdAsPlan(): (usd: number) => string | null {
  const plan = usePlanTotals();
  const rate = plan?.plans.claude.fiveHour?.pctPerUsd;
  return (usd) => {
    const p = usdToPlanPct(usd, rate);
    return p === null ? null : `≈ ${planPct(p)} of 5-hour window`;
  };
}

/**
 * The 5-hour window's % per dollar at the recent rate (from the same shared totals), for limits that stay in dollars
 * underneath: "about 9% of your 5-hour window ($20)" (lib/plan.ts limitText, pctAndDollars). Null while there is no
 * rate yet: show the limit's dollars alone then.
 */
export function usePlanRate(): number | null {
  return usePlanTotals()?.plans.claude.fiveHour?.pctPerUsd ?? null;
}
