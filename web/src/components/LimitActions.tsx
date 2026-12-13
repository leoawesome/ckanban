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

/** "Continue now" and "Don't auto-continue" / "Auto-continue" for a ticket waiting on the usage limit. */
/** secondary: also show the auto-continue switch (the drawer's one-line banner shows it only under Details). */
/** other: also show "Continue on B" when another Claude account has usage left (off where the banner's main row has it). */
/** plain: "Continue now" isn't the filled button (the hand-off banner already has one). */
export function LimitActions({ slug, ticket, onError, small, secondary = true, plain = false, other = true }: { slug: string; ticket: Ticket; onError: (msg: string) => void; small?: boolean; secondary?: boolean; plain?: boolean; other?: boolean }) {
  const [busy, setBusy] = useState(false);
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
  return (
    <div className="limit-actions" onKeyDown={(e) => e.stopPropagation()}>
      <button className={`btn${plain ? "" : " primary"}${size}`} disabled={busy} onClick={run(() => api.limitContinue(slug, ticket.id))}
        title="Send “continue” to Claude now">Continue now</button>
      {other && <ContinueOnOther slug={slug} ticket={ticket} onError={onError} className={`btn${size}`} hint={false} />}
      {secondary && ticket.limit && (
        <button className={`btn${size}`} disabled={busy} onClick={run(() => api.limitAuto(slug, ticket.id, !auto))}
          title={auto ? "Wait for you instead of continuing at the reset" : "Send “continue” once the limit resets"}>
          {auto ? "Don't auto-continue" : "Auto-continue"}
        </button>
      )}
      {other && <ContinueHint ticket={ticket} />}
    </div>
  );
}

/** The Chrome hint after a row of buttons that holds ContinueOnOther (its own hint would sit between the buttons). */
export function ContinueHint({ ticket }: { ticket: Ticket }) {
  const accounts = useClaudeAccounts();
  const other = continueAccount(ticket, accounts);
  if (!other || !chromeWaitText(ticket)) return null;
  return <span className="limit-hint" id={`run-other-${ticket.id}`}>{runOnOtherHint(other.name)}</span>;
}
