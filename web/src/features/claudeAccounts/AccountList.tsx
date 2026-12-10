import { useState } from "react";
import { toast } from "../../components/toast";
import { api } from "../../lib/api";
import { useNow } from "../../hooks/useNow";
import type { ClaudeAccount } from "../../lib/api/types/claudeAccounts";
import type { UsageResult } from "../usage/usage";
import { usageTone } from "../usage/usage";
import { DEFAULT_ACCOUNT, accountById, autoSwitchLine, several, switchedText, topPercent, usageLine, usageOf } from "./accountsText";
import { requestSignIn, setAccounts, useClaudeAccounts } from "./useClaudeAccounts";

const failed = (e: unknown) => toast((e as Error)?.message || "The board didn't answer. Try again.", { tone: "error" });

/**
 * "New runs use": one row per Claude account with its plan usage; a tap switches the account new runs use. With one
 * account it is only "+ Add account". Runs that need Chrome stay on the account marked Chrome (picked below the list).
 * aUsage: account A's usage (/api/usage), which the panel already has.
 */
export function AccountList({ aUsage }: { aUsage: UsageResult | null }) {
  const s = useClaudeAccounts();
  const now = useNow();
  const [busy, setBusy] = useState(false);
  if (!s) return null;
  const many = several(s);
  const chrome = accountById(s, s.chrome)?.name ?? "A";

  const use = (a: ClaudeAccount) => {
    if (a.id === s.active || busy) return;
    setBusy(true);
    api.claudeAccountUse(a.id)
      .then((next) => { setAccounts(next); toast(switchedText(next, a.id)); })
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
  const remove = (a: ClaudeAccount) => {
    api.claudeAccountRemove(a.id).then(setAccounts).catch(failed);
  };
  const setAuto = (on: boolean) => {
    api.claudeAccountAuto(on).then(setAccounts).catch(failed);
  };
  const markChrome = (id: string) => {
    api.claudeAccountChrome(id).then(setAccounts).catch(failed);
  };

  return (
    <div className="acct-list">
      {many && <h4 id="acct-list-h">New runs use</h4>}
      {many && (
        <ul className="acct-rows" aria-labelledby="acct-list-h">
          {s.accounts.map((a) => {
            const u = usageOf(a, aUsage);
            const pct = topPercent(u);
            const on = a.id === s.active;
            const out = a.signedIn === false && a.id !== DEFAULT_ACCOUNT;
            return (
              <li key={a.id} className={`acct-row${on ? " on" : ""}`}>
                <button type="button" className="acct-pick" aria-pressed={on} disabled={out || busy} onClick={() => use(a)}>
                  <span className="acct-av" aria-hidden>{a.name}</span>
                  <span className="acct-who">
                    <span className="acct-name">Account {a.name}{a.email && <span className="acct-email"> · {a.email}</span>}</span>
                    <span className="acct-sub">{usageLine(a, u, now)}</span>
                    {pct !== null && <span className="usage-bar acct-bar" aria-hidden><i className={usageTone(pct)} style={{ width: `${Math.min(100, pct)}%` }} /></span>}
                  </span>
                  {a.id === s.chrome && <span className="acct-chrome">Chrome</span>}
                </button>
                {out && (
                  <span className="acct-fix">
                    <button type="button" className="btn small" onClick={() => requestSignIn({ id: a.id, name: a.name })}>Sign in</button>
                    <button type="button" className="btn small" onClick={() => remove(a)}>Remove</button>
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {many && (
        <label className="acct-auto">
          <span className="acct-who">
            <span className="acct-name">Switch by itself</span>
            <span className="acct-sub">{autoSwitchLine(s)}</span>
          </span>
          <input type="checkbox" role="switch" className="switch" aria-label="Switch by itself" checked={s.auto} onChange={(e) => setAuto(e.target.checked)} />
        </label>
      )}
      <button type="button" className="link-btn acct-add" onClick={add} disabled={busy}>+ Add account</button>
      {many && (
        <div className="acct-note">
          <div className="acct-chrome-pick" role="group" aria-labelledby="acct-chrome-h">
            <span id="acct-chrome-h">Chrome is signed in to</span>
            {s.accounts.map((a) => (
              <button key={a.id} type="button" className={`chip${a.id === s.chrome ? " on" : ""}`} aria-pressed={a.id === s.chrome} onClick={() => markChrome(a.id)}>{a.name}</button>
            ))}
          </div>
          <p>Tickets that use Chrome stay on {chrome}, the account Chrome is signed in to. Runs already going keep their account.</p>
        </div>
      )}
    </div>
  );
}
