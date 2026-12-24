import type { PlanUsed } from "../../lib/api/types/usage";
import { planOf, planPct } from "../../lib/plan";

export function cardPlan(used: PlanUsed | null | undefined, ai: string) {
  const codex = ai === "codex";
  const provider = codex ? "codex" : "claude";
  const five = planOf(used, "fiveHour", provider);
  const week = planOf(used, "week", provider);
  // It adds up every task, so a share can pass one whole window. No plan has 110% of a window: the card says the week then.
  const over = five !== null && five > 100 && !!week;
  const share = five ?? (codex ? week : null);
  if (share === null || share <= 0) return null;
  const named = codex ? "Codex " : "";
  const inFive = five === null ? "" : `${planPct(five)} of ${named}5h`;
  const inWeek = week === null ? "" : `${planPct(week)} of ${named}week`;
  const [label, other] = five === null || over ? [inWeek, inFive] : [inFive, inWeek];
  const claude = planOf(used, "fiveHour");
  const extra = codex && claude !== null ? ` Claude used ${planPct(claude)} of its 5-hour window.` : "";
  return { share, label, weekly: other && ` and ${other}`, extra };
}
