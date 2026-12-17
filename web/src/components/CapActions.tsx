import { useDeskName } from "../features/ticket/DeskName";
import { useState } from "react";
import { api, type Ticket } from "../lib/api";
import { capStep } from "../features/usage/capText";
import { aboutPct, limitDollars, limitText } from "../lib/plan";
import { usePlanRate } from "../hooks/usePlanTotals";

/**
 * "Continue with about 2% more" for a ticket whose run stopped at its spending cap: "continue" with a cap of $Y for that
 * run (the cap stays in dollars; "Continue with +$Y" without window history).
 */
export function CapActions({ slug, ticket, onError, small }: { slug: string; ticket: Ticket; onError: (msg: string) => void; small?: boolean }) {
  const { who } = useDeskName();
  const [busy, setBusy] = useState(false);
  const rate = usePlanRate();
  const step = capStep(ticket);
  const about = aboutPct(step, rate);
  const go = async (e: React.MouseEvent) => {
    e.stopPropagation();
    setBusy(true);
    try {
      await api.capContinue(slug, ticket.id, step);
    } catch (err: any) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="limit-actions" onKeyDown={(e) => e.stopPropagation()}>
      <button className={`btn primary${small ? " small" : ""}`} disabled={busy} onClick={go}
        title={`Send “continue” to ${who}; this run may use up to ${limitText(step, rate)} more`}>
        {about ? `Continue with ${about} more` : `Continue with +${limitDollars(step)}`}
      </button>
    </div>
  );
}
