import { useEffect, useRef, useState } from "react";
import { RefreshIcon } from "../../components/icons";
import { useLayer } from "../../lib/layers";
import { fullTime, timeAgo } from "../../lib/time";
import { useNow } from "../../hooks/useNow";
import { runStatusText } from "../board/boardStats";
import { pillText, planNow, resetLine, resetText, shortLabel, staleNote, usageError, usageTone, usageWindows, worstTone } from "./usage";
import type { UsageState } from "../../hooks/useUsage";
import { machine } from "../../lib/host";
import { AccountList } from "../claudeAccounts/AccountList";
import { accountById, accountLabel, outOfUsage, several, usageOf } from "../claudeAccounts/accountsText";
import { reloadAccounts, useClaudeAccounts, useSignInRequest } from "../claudeAccounts/useClaudeAccounts";
import type { ClaudeAccountsState } from "../../lib/api/types/claudeAccounts";
import type { UsageResult } from "./usage";
import { reloadProviders, useProviders, useWantUsage } from "../../hooks/useProviders";
import { aiWindows, planName, type AiWindow } from "../settings/aiSettingsText";
import type { ProviderInfo } from "../../lib/api/types/providers";

/** The AIs other than Claude that report plan usage (signed in, with windows): Codex today. Built from the providers
 *  list, so another AI's block shows once the server fills its `usage`. */
function otherAis(list: ProviderInfo[] | null, now: number): { info: ProviderInfo; windows: AiWindow[] }[] {
  return (list ?? []).filter((p) => p.id !== "claude").map((info) => ({ info, windows: aiWindows(info, now) })).filter((x) => x.windows.length > 0);
}

/** "5 hour" → "5-hour", "weekly" → "Week" (the words Claude's rows use). */
const aiLabel = (w: AiWindow): string => (w.label === "weekly" ? "Week" : w.label === "5 hour" ? "5-hour" : w.label[0].toUpperCase() + w.label.slice(1));
const aiShort = (w: AiWindow): string => (w.label === "weekly" ? "Week" : w.label === "5 hour" ? "5h" : aiLabel(w));
/** The heading's plan words: " · ChatGPT Team". */
const planWords = (info: ProviderInfo): string => {
  const plan = planName(info);
  return plan ? ` · ${plan}` : "";
};

/** The popover's blocks for the other AIs: the same bars and reset line as Claude's. */
function OtherAiBlocks() {
  useWantUsage();
  const now = useNow();
  const ais = otherAis(useProviders(), now);
  return <>{ais.map(({ info, windows }) => (
    <section key={info.id} className="usage-ai" aria-label={`${info.name} plan usage`}>
      <h4>{info.name} plan usage<span className="usage-ai-plan">{planWords(info)}</span></h4>
      {windows.map((w) => {
        const reset = resetText(w.resetsAt, now);
        return (
          <div key={w.label} className="usage-row">
            <div className="usage-top"><span>{aiLabel(w)}</span><b>{w.percent}%</b></div>
            <div className="usage-bar"><i className={usageTone(w.percent)} style={{ width: `${Math.min(100, w.percent)}%` }} /></div>
            {reset && <div className="usage-sub" title={w.resetsAt ? fullTime(w.resetsAt) : undefined}>{reset}</div>}
          </div>
        );
      })}
    </section>
  ))}</>;
}

/** The phone box's rows for the other AIs. */
function OtherAiRows() {
  useWantUsage();
  const now = useNow();
  const ais = otherAis(useProviders(), now);
  return <>{ais.map(({ info, windows }) => (
    <section key={info.id} className="usage-box-ai" aria-label={`${info.name} plan usage`}>
      <div className="usage-box-ai-head">{info.name} plan usage<span className="usage-ai-plan">{planWords(info)}</span></div>
      {windows.map((w) => {
        const reset = resetLine(w.resetsAt, now);
        return (
          <div key={w.label} className="usage-box-row">
            <span className="usage-box-label">{aiShort(w)}</span>
            <span className="usage-bar"><i className={usageTone(w.percent)} style={{ width: `${Math.min(100, w.percent)}%` }} /></span>
            <b>{w.percent}%</b>
            {reset && <span className="usage-box-reset" title={w.resetsAt ? fullTime(w.resetsAt) : undefined}>{reset}</span>}
          </div>
        );
      })}
    </section>
  ))}</>;
}

/** With several Claude accounts: the active one, its usage (A's is /api/usage), and whether Chrome's account (when it
 *  isn't the active one) is out of usage. One account: A's usage as before. */
function activeUsage(accounts: ClaudeAccountsState | null, aUsage: UsageResult | null) {
  if (!several(accounts)) return { name: null, usage: aUsage, chromeOut: false };
  const active = accountById(accounts, accounts.active);
  const chrome = accountById(accounts, accounts.chrome);
  return {
    name: active?.name ?? null,
    usage: active ? usageOf(active, aUsage) : aUsage,
    chromeOut: !!chrome && chrome.id !== accounts.active && outOfUsage(usageOf(chrome, aUsage)),
  };
}

/** What the status pill says about the board shown; null until its tickets have loaded. */
export interface BoardRuns {
  runs: number;
  /** Runs doing a ticket's work (not Planning chats or replies). */
  slots: number;
  queued: number;
  /** Huddle agents working. */
  agents: number;
  /** The Mac is kept awake until the work on the boards finishes. */
  awake: boolean;
}

/**
 * Header status pill: the board's runs and the plan's own 5-hour and weekly % ("2 working · 5-hour 42% · week 18%";
 * phones hide it and show the bars in the More sheet). Click for the details: working runs, queue, huddle agents and the plan usage bars. Data from useUsage, shared
 * with the phone UsageBox. `board`: undefined without a board, null while its tickets load (no count is shown then).
 */
export function StatusPill({ state, board, openRequest }: { state: UsageState; board?: BoardRuns | null; openRequest?: number }) {
  const { loading, plan } = state;
  const accounts = useClaudeAccounts();
  const acc = activeUsage(accounts, state.usage);
  const usage = acc.usage;
  const load = () => { state.load(); reloadAccounts(); reloadProviders(); };
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const pill = useRef<HTMLButtonElement>(null);
  const now = useNow();

  // An added account's sign-in sheet opened from the panel: the panel steps aside.
  const signIn = useSignInRequest();
  useEffect(() => {
    if (signIn) setOpen(false);
  }, [signIn]);

  // ⌘K "Usage" opens the panel.
  useEffect(() => {
    if (openRequest) setOpen(true);
  }, [openRequest]);

  useLayer(() => {
    setOpen(false);
    pill.current?.focus();
  }, { active: open });
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  const error = usageError(usage);
  const failed = !!error;
  const stale = staleNote(usage);
  const windows = usageWindows(usage);
  const tone = failed || !windows.length ? "ok" : worstTone(windows);
  const runs = board ? runStatusText(board.runs, board.queued) : null;
  const loadingRuns = board === null;
  // The plan totals the board keeps are account A's: with another account active, its own windows are shown.
  const numbers = pillText(runs, acc.name && acc.name !== "A" ? planNow(null, windows) : planNow(plan, windows));
  const label = [acc.name ? accountLabel(acc.name) : null, numbers].filter(Boolean).join(" · ") || (loadingRuns ? "" : "Usage");

  return (
    <div className="usage" ref={root}>
      <button ref={pill} className={`pill usage-pill${tone === "ok" ? "" : ` ${tone}`}${loadingRuns ? " is-loading" : ""}`} aria-haspopup="dialog" aria-expanded={open}
        aria-label={loadingRuns ? `Loading the board${label ? `. ${label}` : ""}` : undefined}
        onClick={() => setOpen((v) => !v)} title="Runs on this board, and how much of your Claude plan's 5-hour and weekly windows is used">
        {loadingRuns && <span className="pill-skeleton" aria-hidden />}
        {acc.chromeOut && <span className="acct-dot" role="img" aria-label="Chrome's account is out of usage" title="Chrome's account is out of usage: tickets that use Chrome wait until it resets" />}
        {loadingRuns && label ? ` · ${label}` : label}
        {several(accounts) && accounts.auto && <span className="acct-auto-mark" title="Switches account by itself when one runs out">Auto</span>}
      </button>
      {open && (
        <div className="usage-pop" role="dialog" aria-label="Runs and plan usage">
          {board !== undefined && (
            <div className="usage-runs">
              <h4>This board</h4>
              {!board ? <p className="muted small">Loading…</p> : <>
                <div className="usage-top"><span>Tickets working</span><b>{board.slots}</b></div>
                <div className="usage-sub">
                  {board.runs === 0 ? "Nothing is running." : `${board.runs} ${board.runs === 1 ? "run" : "runs"} active.`}
                  {board.queued > 0 && ` ${board.queued} waiting for the folder (another ticket edits it).`}
                  {board.agents > 0 && ` ${board.agents} huddle ${board.agents === 1 ? "agent" : "agents"} working.`}
                </div>
                {board.awake && <div className="usage-sub">Keeping the {machine()} awake until the work on your boards finishes.</div>}
              </>}
            </div>
          )}
          <AccountList aUsage={state.usage} />
          <h4>{acc.name ? `Account ${acc.name} plan usage` : "Claude plan usage"}</h4>
          {error && <p className="usage-error">{error}</p>}
          {!usage && <p className="muted small">Loading…</p>}
          {usage && !failed && !windows.length && <p className="muted small">No usage limits reported for this account.</p>}
          {windows.map((w) => {
            const t = usageTone(w.percent);
            const reset = resetText(w.resetsAt, now);
            return (
              <div key={w.key} className="usage-row">
                <div className="usage-top"><span>{w.label}</span><b>{Math.round(w.percent)}%</b></div>
                <div className="usage-bar"><i className={t} style={{ width: `${w.percent}%` }} /></div>
                {reset && <div className="usage-sub" title={w.resetsAt ? fullTime(w.resetsAt) : undefined}>{reset}</div>}
              </div>
            );
          })}
          {stale && <p className="usage-stale">{stale}</p>}
          <OtherAiBlocks />
          <div className="usage-foot">
            <span title={usage ? fullTime(usage.fetchedAt) : undefined}>
              {usage && !error ? `Updated ${timeAgo(usage.fetchedAt)}` : ""}
            </span>
            <button className="btn small" onClick={load} disabled={loading}>{loading ? "Refreshing…" : <><RefreshIcon size={14} aria-hidden /> Refresh</>}</button>
          </div>
        </div>
      )}
    </div>
  );
}

/** Phone More sheet: Claude plan usage as compact bars with reset times, then each other AI that reports its plan. */
export function UsageBox({ state }: { state: UsageState }) {
  const { loading } = state;
  const acc = activeUsage(useClaudeAccounts(), state.usage);
  const usage = acc.usage;
  const load = () => { state.load(); reloadAccounts(); reloadProviders(); };
  const now = useNow();
  const error = usageError(usage);
  const stale = staleNote(usage);
  const windows = usageWindows(usage);

  return (
    <div className="usage-box">
      <div className="usage-box-head">
        <span>{acc.name ? `Account ${acc.name} plan usage` : "Claude plan usage"}</span>
        <span className="usage-box-updated" title={usage ? fullTime(usage.fetchedAt) : undefined}>
          {usage && !error ? `Updated ${timeAgo(usage.fetchedAt)}` : ""}
        </span>
        <button className="btn small" onClick={load} disabled={loading}>{loading ? "Refreshing…" : <><RefreshIcon size={14} aria-hidden /> Refresh</>}</button>
      </div>
      {error && <p className="usage-error">{error}</p>}
      {!usage && <p className="muted small">Loading…</p>}
      {usage && !error && !windows.length && <p className="muted small">No usage limits reported for this account.</p>}
      {windows.map((w) => {
        const reset = resetLine(w.resetsAt, now);
        return (
          <div key={w.key} className="usage-box-row">
            <span className="usage-box-label">{shortLabel(w)}</span>
            <span className="usage-bar"><i className={usageTone(w.percent)} style={{ width: `${w.percent}%` }} /></span>
            <b>{Math.round(w.percent)}%</b>
            {reset && <span className="usage-box-reset" title={w.resetsAt ? fullTime(w.resetsAt) : undefined}>{reset}</span>}
          </div>
        );
      })}
      {stale && <p className="usage-stale">{stale}</p>}
      <OtherAiRows />
      <AccountList aUsage={state.usage} />
    </div>
  );
}
