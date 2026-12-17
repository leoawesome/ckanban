import { useState } from "react";
import { api, type Ticket } from "../../lib/api";
import { useClaudeAccounts } from "../claudeAccounts/useClaudeAccounts";
import { noChromeRunLine } from "../claudeAccounts/accountsText";
import { ArrowDownIcon } from "../../components/icons";
import { LiveLine } from "./ConvTurn";

/**
 * The strip just above the message box (mockup C's two parts, drawn in B's style).
 *
 * DockedLive: while Claude works and its typing bubble is scrolled out of view, a slim 44px row with Claude's face and
 * the same live line ("Using the browser · step 18 · 5s"). A tap goes back to the bottom. It takes the place of the
 * floating jump-down button while Claude works.
 */
export function DockedLive({ action, meta, since, stalled, onTap }: {
  action: string;
  meta?: string;
  since?: string | null;
  stalled?: boolean;
  onTap: () => void;
}) {
  return (
    <button type="button" className={`dock-live${stalled ? " stalled" : ""}`} onClick={onTap}
      aria-label={`${action}. Jump to the latest`}>
      <span className="dock-live-line"><LiveLine action={action} meta={meta} since={since} stalled={stalled} fox quiet /></span>
      <ArrowDownIcon size={16} className="icon dock-live-down" />
    </button>
  );
}

/**
 * AccountLine: after "Run on B" / "Continue on B", one quiet line says the chat keeps running on B (adding "without
 * Claude in Chrome" only when it was a wait for Chrome's account), with "Use A again" (A: Chrome's account) to go
 * back. Hidden with one account.
 */
export function AccountLine({ slug, ticket, onError }: { slug: string; ticket: Ticket; onError: (msg: string) => void }) {
  const line = noChromeRunLine(ticket, useClaudeAccounts());
  const [busy, setBusy] = useState(false);
  if (!line) return null;
  const back = async () => {
    setBusy(true);
    try {
      await api.limitUseChromeAccount(slug, ticket.id);
    } catch (e: any) {
      onError(`Not switched: ${e.message}`);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="acct-line" role="status">
      <span>Running on <b>{line.on}</b>{line.noChrome ? ", without Claude in Chrome" : ""}</span>
      <button type="button" className="btn ghost small" disabled={busy} onClick={back}
        title={line.noChrome ? `Run this chat on ${line.chrome} again, with Claude in Chrome` : `Run this chat on ${line.chrome} again`}>Use {line.chrome} again</button>
    </div>
  );
}
