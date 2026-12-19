import { useCallback, useRef, useState, type Ref } from "react";
import { ChevronLeftIcon } from "../../components/icons";
import { toast } from "../../components/toast";
import { api } from "../../lib/api";
import { machine } from "../../lib/host";
import type { ClaudeAccount } from "../../lib/api/types/claudeAccounts";
import { AvatarFace, useAvatar } from "../avatar/AvatarFace";
import { DEFAULT_ACCOUNT, accountById, autoSwitchLine, several, switchedText } from "./accountsText";
import { switchWarning, type PlanRow } from "../usage/planRows";
import { requestSignIn, retryAccounts, setAccounts, useAccountsRead, useClaudeAccounts } from "./useClaudeAccounts";

const failed = (e: unknown) => toast((e as Error)?.message || "The board didn't answer. Try again.", { tone: "error" });

/** One letter per account as a segmented pick ("New runs use", "Chrome is signed in to"). */
function Letters({ label, accounts, value, onPick, disabled }: {
  label: string; accounts: ClaudeAccount[]; value: string; onPick: (a: ClaudeAccount) => void; disabled?: (a: ClaudeAccount) => boolean;
}) {
  return (
    <div className="segmented acct-seg" role="radiogroup" aria-label={label}>
      {accounts.map((a) => (
        <button key={a.id} type="button" role="radio" aria-checked={a.id === value} className={a.id === value ? "on" : ""}
          disabled={disabled?.(a)} onClick={() => a.id !== value && onPick(a)}>{a.name}</button>
      ))}
    </div>
  );
}

/**
 * The "Claude accounts" view of the usage popup and the phone More sheet: which account new runs use, Switch by
 * itself, which account Chrome is signed in to, the accounts with their emails, and "+ Add account" (its sign-in sheet
 * opens from the sign-in strip, so the popup steps aside). Sign in and Remove show only for a signed-out account. With
 * one account it is "+ Add account" and what a second one is for.
 */
export function ClaudeAccountsView({ onBack, backRef, rows = [] }: { onBack: () => void; backRef?: Ref<HTMLButtonElement>; rows?: PlanRow[] }) {
  const s = useClaudeAccounts();
  const read = useAccountsRead();
  const retry = useRef<HTMLButtonElement | null>(null);
  const rememberRetry = useCallback((button: HTMLButtonElement | null) => {
    // When recovery removes a focused Retry, return to the view's Back button.
    if (!button && retry.current && document.activeElement === retry.current) {
      retry.current.closest(".acct-view")?.querySelector<HTMLButtonElement>(".plan-back")?.focus();
    }
    retry.current = button;
  }, []);
  const look = useAvatar("claude");
  const [busy, setBusy] = useState(false);
  const many = several(s);
  const list = s ? [...s.accounts].sort((a, b) => a.name.localeCompare(b.name)) : [];
  const signedOut = (a: ClaudeAccount) => a.signedIn === false && a.id !== DEFAULT_ACCOUNT;

  const use = (a: ClaudeAccount) => {
    if (!s || busy) return;
    setBusy(true);
    api.claudeAccountUse(a.id)
      .then((next) => { setAccounts(next); toast(switchedText(next, a.id, switchWarning(rows, next, a.id))); })
      .catch(failed)
      .finally(() => setBusy(false));
  };
  const add = () => {
    setBusy(true);
    api.claudeAccountAdd()
      .then((r) => {
        setAccounts(r.state);
        const a = accountById(r.state, r.added);
        if (a) requestSignIn({ id: a.id, name: a.name });
      })
      .catch(failed)
      .finally(() => setBusy(false));
  };
  const remove = (a: ClaudeAccount) => { api.claudeAccountRemove(a.id).then(setAccounts).catch(failed); };
  const setAuto = (on: boolean) => { api.claudeAccountAuto(on).then(setAccounts).catch(failed); };
  const markChrome = (a: ClaudeAccount) => { api.claudeAccountChrome(a.id).then(setAccounts).catch(failed); };

  return (
    <div className="acct-view">
      <div className="plan-head">
        <button type="button" ref={backRef} className="icon-btn plan-back" aria-label="Back to plan usage" onClick={onBack}><ChevronLeftIcon size={16} aria-hidden /></button>
        <h4>Claude accounts</h4>
      </div>
      {read === "failed" || read === "retrying" ? (
        <div className="acct-srow">
          <span className="acct-tx" role="status">
            {read === "retrying" ? "Retrying…" : s ? "Couldn't refresh. Accounts may be out of date." : "Couldn't load Claude accounts."}
          </span>
          <span className="acct-fix">
            <button ref={rememberRetry} type="button" className="btn" aria-disabled={read === "retrying"} onClick={retryAccounts}>Retry</button>
          </span>
        </div>
      ) : !s && <p className="muted small" role="status">Loading…</p>}
      {many && (
        <>
          <div className="acct-srow">
            <span className="acct-tx"><b>New runs use</b><span>Tap a row in the list to switch too.</span></span>
            <Letters label="New runs use" accounts={list} value={s.active} onPick={use} disabled={(a) => busy || signedOut(a)} />
          </div>
          <label className="acct-srow">
            <span className="acct-tx"><b>Switch by itself</b><span>{autoSwitchLine(s)}</span></span>
            <input type="checkbox" role="switch" className="switch" aria-label="Switch by itself" checked={s.auto} onChange={(e) => setAuto(e.target.checked)} />
          </label>
          <div className="acct-srow">
            <span className="acct-tx"><b>Chrome is signed in to</b><span>Tickets that use Chrome always run on this account.</span></span>
            <Letters label="Chrome is signed in to" accounts={list} value={s.chrome} onPick={markChrome} />
          </div>
          <ul className="acct-accs" aria-label="Accounts">
            {list.map((a) => (
              <li key={a.id} className="acct-acc">
                <span className="plan-face" aria-hidden><AvatarFace look={look} size={28} /><span className="plan-letter">{a.name}</span></span>
                <span className="acct-tx">
                  <b>Account {a.name}</b>
                  <span>{a.email ?? (a.id === DEFAULT_ACCOUNT ? `Claude Code's own sign-in on this ${machine()}` : "Email not known yet")}{signedOut(a) ? " · Signed out" : ""}</span>
                </span>
                {signedOut(a) && (
                  <span className="acct-fix">
                    <button type="button" className="btn small" onClick={() => requestSignIn({ id: a.id, name: a.name })}>Sign in</button>
                    <button type="button" className="btn small" onClick={() => remove(a)}>Remove</button>
                  </span>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
      {s && !list.length && <p className="acct-one">No Claude accounts yet.</p>}
      {list.length === 1 && <p className="acct-one">Add a second Claude account to keep tickets running when this one's limit is used up. The board can switch to it by itself.</p>}
      {s && (
        <div className="plan-foot">
          <span className="plan-runs" />
          <button type="button" className="plan-link" onClick={add} disabled={busy}>+ Add account</button>
        </div>
      )}
    </div>
  );
}
