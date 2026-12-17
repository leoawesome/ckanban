import { useState } from "react";
import { api, type Ticket } from "../lib/api";
import { toast } from "./toast";
import { useClaudeAccounts } from "../features/claudeAccounts/useClaudeAccounts";
import { chromeWaitText, continueAccount, continueOnLabel, runOnOtherHint } from "../features/claudeAccounts/accountsText";

/**
 * "Continue on B" for a ticket waiting on a Claude account's usage limit while another account has usage left: one
 * run now on that account, and its later runs stay there until "Use A again" or it runs out. A ticket set to use
 * the user's own Chrome runs without Claude in Chrome there (the hint says so). Nothing when no other account can take it.
 */
export function ContinueOnOther({ slug, ticket, onError, className, hint = true }: {
  slug: string; ticket: Ticket; onError: (msg: string) => void;
  /** The button's classes ("btn small", "btn small handoff-btn"). */
  className: string;
  /** Show the Chrome hint as a line after the button (else only as its tooltip and description). */
  hint?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const accounts = useClaudeAccounts();
  const other = continueAccount(ticket, accounts);
  if (!other) return null;
  const chrome = !!chromeWaitText(ticket);
  const hintText = chrome ? runOnOtherHint(other.name) : null;
  const hintId = hintText ? `run-other-${ticket.id}` : undefined;
  const go = async (e: React.MouseEvent) => {
    e.stopPropagation();
    setBusy(true);
    try {
      const r = await api.limitRunWithoutChrome(slug, ticket.id);
      toast(chrome ? `Running on ${r.account} from now on, without Claude in Chrome.` : `Continuing on ${r.account} from now on.`);
    } catch (err: any) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <button type="button" className={className} disabled={busy} aria-describedby={hintId}
        title={hintText ?? `Carry on now with Claude account ${other.name}`} onClick={(e) => void go(e)}>
        {continueOnLabel(other.name)}
      </button>
      {hint && hintText && <span className="limit-hint" id={hintId}>{hintText}</span>}
    </>
  );
}
