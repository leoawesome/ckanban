import type { PlanUsed } from "../../lib/api/types/usage";
import { planOf, planPct } from "../../lib/plan";

export function cardPlan(used: PlanUsed | null | undefined, ai: string) {
  const codex = ai === "codex";
  const provider = codex ? "codex" : "claude";
  const five = planOf(used, "fiveHour", provider);
  const week = planOf(used, "week", provider);
  const share = five ?? (codex ? week : null);
  if (share === null || share <= 0) return null;
  const window = five === null ? "week" : "5h";
  const label = `${planPct(share)} of ${codex ? "Codex " : ""}${window}`;
  const claude = planOf(used, "fiveHour");
  const extra = codex && claude !== null ? ` Claude used ${planPct(claude)} of its 5-hour window.` : "";
  const weekly = five !== null && week !== null ? ` and ${planPct(week)} of ${codex ? "Codex " : ""}week` : "";
  return { share, label, weekly, extra };
}
