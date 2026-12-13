import { useState } from "react";
import { api, type Ticket } from "../lib/api";
import { toast } from "./toast";
import { useClaudeAccounts } from "../features/claudeAccounts/useClaudeAccounts";
import { chromeWaitText, otherAccount, runOnOtherHint } from "../features/claudeAccounts/accountsText";

/** "Continue now" and "Don't auto-continue" / "Auto-continue" for a ticket waiting on the usage limit. */
/** secondary: also show the auto-continue switch (the drawer's one-line banner shows it only under Details). */
/** A ticket waiting for Chrome's account (several Claude accounts) also gets "Run on B", which keeps it on B without Claude in Chrome until the user switches back. */
/** plain: "Continue now" isn't the filled button (the hand-off banner already has one). */
export function LimitActions({ slug, ticket, onError, small, secondary = true, plain = false }: { slug: string; ticket: Ticket; onError: (msg: string) => void; small?: boolean; secondary?: boolean; plain?: boolean }) {
  const [busy, setBusy] = useState(false);
  const accounts = useClaudeAccounts();
  const run = (fn: () => Promise<unknown>) => async (e: React.MouseEvent) => {
    e.stopPropagation();
    setBusy(true);
    try {
      await fn();
    } catch (err: any) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  };
  const auto = !!ticket.limit?.auto;
  const size = small ? " small" : "";
  // Only for a wait on Chrome's account, and only when another account could take it now.
  const other = chromeWaitText(ticket) ? otherAccount(accounts) : null;
  const hintId = other ? `run-other-${ticket.id}` : undefined;
  return (
    <div className="limit-actions" onKeyDown={(e) => e.stopPropagation()}>
      <button className={`btn${plain ? "" : " primary"}${size}`} disabled={busy} onClick={run(() => api.limitContinue(slug, ticket.id))}
        title="Send “continue” to Claude now">Continue now</button>
      {other && (
        <button className={`btn${size}`} disabled={busy} aria-describedby={hintId} title={runOnOtherHint(other.name)}
          onClick={run(async () => {
            const r = await api.limitRunWithoutChrome(slug, ticket.id);
            toast(`Running on ${r.account}, without Claude in Chrome.`);
          })}>
          Run on {other.name}
        </button>
      )}
      {secondary && ticket.limit && (
        <button className={`btn${size}`} disabled={busy} onClick={run(() => api.limitAuto(slug, ticket.id, !auto))}
          title={auto ? "Wait for you instead of continuing at the reset" : "Send “continue” once the limit resets"}>
          {auto ? "Don't auto-continue" : "Auto-continue"}
        </button>
      )}
      {other && <span className="limit-hint" id={hintId}>{runOnOtherHint(other.name)}</span>}
    </div>
  );
}
