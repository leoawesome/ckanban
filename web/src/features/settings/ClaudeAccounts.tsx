// The bottom of the Claude card (Team → Defaults): "Use extra credit", then the Accounts row. Closed, that row is the only
// sign that Claude work can use several accounts. Open: which account new runs use, each one's usage, "Switch by itself", and signing in to one
// more. Every change here counts for all boards and is saved at once, without the page's Save.
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { ChevronRightIcon, CloseIcon, PlusIcon } from "../../components/icons";
import { toast } from "../../components/toast";
import { api, onReconnect, subscribe } from "../../lib/api";
import type { ClaudeAccount, ClaudeAccounts as Accounts } from "../../lib/api/types/claudeSignin";
import { machine } from "../../lib/host";
import { ClaudeSignInSheet } from "../claudeSignin/ClaudeSignInSheet";
import { OptionRow, RadioGroup } from "../desk/rows";
import { overPage } from "../ticket/CarrySheet";
import { accountTag, accountUsage, cantSwitch, creditHelp, nameInText } from "./claudeAccountsText";
import { Row, SwitchRow } from "./settingsParts";

/** The list, kept fresh by its event. Only the newest answer counts: an older one may be from before a change. */
function useAccounts() {
  const [list, setList] = useState<Accounts | null>(null);
  const [failed, setFailed] = useState(false);
  const seq = useRef(0);
  const take = useCallback(async (ask: Promise<Accounts>) => {
    const mine = ++seq.current;
    const got = await ask;
    if (!Array.isArray(got?.accounts)) throw new Error("Couldn't load the accounts.");
    if (mine === seq.current) { setList(got); setFailed(false); }
  }, []);
  const load = useCallback((check = false) => {
    const mine = seq.current + 1;
    take(api.claudeAccounts(check)).catch(() => { if (mine === seq.current) setFailed(true); });
  }, [take]);
  useEffect(() => {
    load();
    const offReconnect = onReconnect(() => load());
    const off = subscribe((e) => { if (e.type === "claude-accounts.updated") load(); });
    return () => { seq.current++; off(); offReconnect(); };
  }, [load]);
  return { list, failed, load, take };
}

/** `startOpen`: the user came for the accounts (a teammate's Accounts row), so the list is open and has the focus. */
export function ClaudeAccounts({ startOpen = false }: { startOpen?: boolean }) {
  const { list, failed, load, take } = useAccounts();
  const [open, setOpen] = useState(startOpen);
  const head = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState(false);
  const [signIn, setSignIn] = useState<{ account?: string; name?: string } | null>(null);
  const [removing, setRemoving] = useState<ClaudeAccount | null>(null);
  const id = useId();
  const several = (list?.accounts.length ?? 0) > 1;
  const cant = list && cantSwitch(list);

  useEffect(() => {
    if (!startOpen) return;
    head.current?.focus({ preventScroll: true });
    load(true);
  }, []);

  const change = (ask: () => Promise<Accounts>) => {
    if (busy) return;
    setBusy(true);
    take(ask())
      .catch((e: Error) => toast(e.message || "The board didn't answer. Try again.", { tone: "error" }))
      .finally(() => setBusy(false));
  };
  const toggle = () => {
    // The sign-ins and usage are asked again only when the list opens; the answers come with the event.
    if (!open) load(true);
    setOpen(!open);
  };

  return (<>
    {/* No switch before its position is known: one drawn on that jumps to off would say the wrong thing about money. */}
    {list ? <SwitchRow label="Use extra credit" help={creditHelp(list)} checked={list.credit} disabled={busy} onChange={(on) => change(() => api.claudeAccountCredit(on))} />
      : <Row label="Use extra credit" help={failed ? "Couldn't load this setting." : "Loading…"}>{failed && <button type="button" className="btn" onClick={() => load()}>Try again</button>}</Row>}
    <div className="bset-acc">
      <button ref={head} type="button" className="bset-fold-head" aria-expanded={open} aria-controls={open ? id : undefined} onClick={toggle}>
        <span className="bset-row-label">Accounts</span>
        <span className="bset-acc-end">
          {several && !open && (cant ? <span className="bset-acc-warn">{cant.row}</span>
            : <span aria-label={`${list!.accounts.length} accounts`}>{list!.accounts.length}</span>)}
          <ChevronRightIcon size={16} className="icon bset-fold-chev" aria-hidden />
        </span>
      </button>
      {open && (
        <div id={id}>
          {!list ? (
            <p className="bset-acc-note" role="status">
              {failed ? <>Couldn't load the accounts. <button type="button" className="bset-link" onClick={() => load(true)}>Try again</button></> : "Loading…"}
            </p>
          ) : (
            <RadioGroup label="Claude account" className="bset-acc-list">
              {list.accounts.map((a) => {
                const out = a.signedIn === false;
                const tag = accountTag(a);
                return (
                  <div key={a.id} className="bset-acc-row">
                    <OptionRow title={a.name} picked={a.chosen} off={out ? "Signed out" : undefined}
                      sub={<>{a.email && <span>{a.email}</span>}<span>{accountUsage(a)}</span></>}
                      right={tag && <span className={`badge ${tag.tone}`}>{tag.label}</span>}
                      onPick={() => { if (!a.chosen) change(() => api.claudeAccountChoose(a.id)); }} />
                    {out && <button type="button" className="btn" aria-label={`Sign in to ${nameInText(a.name)}`} onClick={() => setSignIn(a.main ? {} : { account: a.id, name: a.name })}>Sign in</button>}
                    {!a.main && (out
                      ? <button type="button" className="btn" aria-label={`Remove ${nameInText(a.name)}`} onClick={() => setRemoving(a)}>Remove</button>
                      : <button type="button" className="icon-btn" aria-label={`Remove ${nameInText(a.name)}`} title="Remove" onClick={() => setRemoving(a)}><CloseIcon size={14} aria-hidden /></button>)}
                  </div>
                );
              })}
            </RadioGroup>
          )}
          {several && (
            <SwitchRow label="Switch by itself" checked={list!.auto} disabled={busy} onChange={(on) => change(() => api.claudeAccountAuto(on))}
              help={cant?.help ?? "When one runs out, work carries on with the other. It goes back when the first resets."} />
          )}
          {list?.canAdd && (
            <div className="bset-acc-add">
              <button type="button" className="bset-link" onClick={() => setSignIn({ account: "new" })}><PlusIcon size={12} aria-hidden />Add account</button>
            </div>
          )}
        </div>
      )}
      {/* Over the page, and its own form's submit stays out of the settings form around this card. */}
      {signIn && overPage(<div onSubmit={(e) => e.stopPropagation()}><ClaudeSignInSheet {...signIn} onClose={() => { setSignIn(null); load(); }} /></div>)}
      {removing && overPage(
        <ConfirmDialog title={`Remove ${nameInText(removing.name)}?`} confirmLabel="Remove" busyLabel="Removing…" onCancel={() => setRemoving(null)}
          onConfirm={async () => { await take(api.claudeAccountRemove(removing.id)); setRemoving(null); }}>
          <p>{removing.email ? <><b>{removing.email}</b> is</> : "It is"} signed out on this {machine()} and leaves the list. Your chats, skills and settings stay.</p>
        </ConfirmDialog>,
      )}
    </div>
  </>);
}
