import { useCallback, useEffect, useState } from "react";
import { api, type PlanTotals } from "../lib/api";
import type { UsageResult } from "../features/usage/usage";
import { refreshPlanTotals, usePlanTotals } from "./usePlanTotals";

export interface UsageState {
  usage: UsageResult | null;
  loading: boolean;
  /** Ask for plan usage now (the Refresh button; the server allows one check a minute). */
  load: () => void;
  /** The plan's own totals (GET /api/plan), kept fresh as the board works; null until the first answer. */
  plan: PlanTotals | null;
}

/**
 * Claude plan usage (loads once on page open, then only on Refresh) and the plan's totals the board keeps checking
 * (usePlanTotals). Shared by the header pill and the phone More sheet.
 */
export function useUsage(): UsageState {
  const [usage, setUsage] = useState<UsageResult | null>(null);
  const [loading, setLoading] = useState(false);
  const plan = usePlanTotals();

  const fetchUsage = useCallback((fresh: boolean) => {
    setLoading(true);
    api.usage(fresh)
      .then(setUsage)
      // Keep numbers already shown when the board server can't be reached.
      .catch((e: Error) => setUsage((u) => {
        const error = e.message || "Could not reach the board server";
        return u && "windows" in u ? { ...u, stale: true, error, limited: false } : { error, fetchedAt: new Date().toISOString() };
      }))
      .finally(() => {
        setLoading(false);
        if (fresh) refreshPlanTotals(true);
      });
  }, []);
  const load = useCallback(() => fetchUsage(true), [fetchUsage]);
  // Page open: the server's cached answer (it asks Anthropic only when that is a few minutes old).
  useEffect(() => fetchUsage(false), [fetchUsage]);

  return { usage, loading, load, plan };
}
