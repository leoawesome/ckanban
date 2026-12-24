import { useCallback, useEffect, useState } from "react";
import { api, subscribe, type PlanTotals } from "../lib/api";
import type { UsageResult } from "../features/usage/usage";
import { refreshPlanTotals, usePlanTotals } from "./usePlanTotals";
import { reloadProviders } from "./useProviders";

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
 * (usePlanTotals). Shared by the header pill and the phone Menu.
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
  // Claude work moved to another account (or back): every place with Claude's usage shows the one in use.
  useEffect(() => subscribe((e) => {
    if (e.type !== "claude-accounts.updated") return;
    fetchUsage(false);
    refreshPlanTotals(true);
    reloadProviders();
  }), [fetchUsage]);

  return { usage, loading, load, plan };
}
