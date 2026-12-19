// Plan usage at a glance, shared by the header (meters and popup) and the phone More sheet: one row per Claude account
// (or "Claude" alone), then each other AI that reports plan windows, each with its 5-hour and longer window side by
// side. The words and rules live in planRows.ts.
import { useEffect, useRef, useState } from "react";
import { ChevronRightIcon, RefreshIcon } from "../../components/icons";
import { toast } from "../../components/toast";
import { api } from "../../lib/api";
import { fullTime, timeAgo } from "../../lib/time";
import { machine } from "../../lib/host";
import { useNow } from "../../hooks/useNow";
import type { UsageState } from "../../hooks/useUsage";
import type { ClaudeAccountsState } from "../../lib/api/types/claudeAccounts";
import { reloadProviders, useProviders } from "../../hooks/useProviders";
import { AvatarFace, useAvatar } from "../avatar/AvatarFace";
import { switchedText } from "../claudeAccounts/accountsText";
import { reloadAccounts, setAccounts, useAccountsRead, useClaudeAccounts } from "../claudeAccounts/useClaudeAccounts";
import { cellReset, claudeRows, foldMeters, meterPercent, meterSays, meterText, meterTip, moreUsageAlert, noteText, otherRows, rowChips, runsLine, settleRows, switchWarning, type PlanCell, type PlanRow } from "./planRows";
import { staleNote, usageError, usageTone } from "./usage";

/** What the board's runs line says; null while its tickets load. */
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

/** Every row: Claude's accounts first, then the other AIs. */
export function usePlanRows(state: UsageState): { rows: PlanRow[]; accounts: ClaudeAccountsState | null } {
  const accounts = useClaudeAccounts();
  const providers = useProviders();
  // Every 30s, so a window whose reset time passes flips to "Reset, updating" without a reload.
  const now = useNow();
  return { rows: settleRows([...claudeRows(accounts, state.usage, state.plan), ...otherRows(providers, now)], now), accounts };
}

/** The phone More dot's part: "Claude B is full" when the account in use, Chrome's or another AI is full. */
export function useUsageSummary(state: UsageState) {
  const { rows, accounts } = usePlanRows(state);
  const read = useAccountsRead();
  // The fallback Claude usage row isn't evidence of an account.
  const count = accounts && read === "ready"
    ? accounts.accounts.length + rows.filter(row => row.bot !== "claude").length
    : null;
  return { alert: moreUsageAlert(rows), count };
}

/** Ask for everything again: Claude's usage, the accounts and the other AIs (the refresh button). */
export const reloadAll = (state: UsageState) => { state.load(); reloadAccounts(); reloadProviders(); };

/** The AI's face, with the account letter in the corner when there are several Claude accounts. Decorative. */
export function RowFace({ row, size }: { row: PlanRow; size: number }) {
  const look = useAvatar(row.bot);
  return (
    <span className="plan-face" aria-hidden>
      <AvatarFace look={look} size={size} />
      {row.letter && <span className="plan-letter">{row.letter}</span>}
    </span>
  );
}

/** The header meters: one per row with numbers, the account new runs use outlined, more than 6 folded into "+N". */
export function UsageMeters({ rows, onOpen, open }: { rows: PlanRow[]; onOpen: () => void; open: boolean }) {
  const now = useNow();
  const { shown, more } = foldMeters(rows);
  if (!shown.length) return null;
  const several = rows.filter((r) => r.bot === "claude").length > 1;
  const says = `Plan usage: ${shown.map(meterSays).join("; ")}${more ? `; and ${more} more` : ""}`;
  return (
    <div className="plan-meters" role="group" aria-label={says}>
      {shown.map((r) => {
        const tip = meterTip(r, now);
        const tone = usageTone(meterPercent(r) ?? 0);
        const id = `meter-tip-${r.key.replace(/\W/g, "-")}`;
        return (
          <span key={r.key} className="plan-meter-wrap">
            <button type="button" className={`plan-meter ${tone}${several && r.inUse ? " on" : ""}`} aria-haspopup="dialog" aria-expanded={open}
              aria-label={meterSays(r)} aria-describedby={id} onClick={onOpen}>
              <RowFace row={r} size={20} />
              {meterText(r)}
            </button>
            {!open && (
              <span className="plan-tip" role="tooltip" id={id}>
                <b>{tip.title}</b>
                {tip.lines.map((l) => <span key={l}>{l}</span>)}
              </span>
            )}
          </span>
        );
      })}
      {more > 0 && <button type="button" className="plan-meter" aria-label={`${more} more: open plan usage`} onClick={onOpen}>+{more}</button>}
    </div>
  );
}

/** One window cell: label, %, bar and reset line; "–" when the AI has no such window. */
function Cell({ cell, label, now }: { cell: PlanCell | null; label: string; now: number }) {
  if (!cell) {
    return <span className="plan-cell"><span className="plan-cell-top"><span>{label}</span><b className="muted" aria-label={`${label}: none`}>–</b></span></span>;
  }
  const pct = Math.round(cell.percent);
  const tone = usageTone(pct);
  const reset = cellReset(cell, now);
  return (
    <span className={`plan-cell${pct >= 100 ? " full" : ""}`}>
      <span className="plan-cell-top"><span>{cell.label}</span><b>{pct}%</b></span>
      <span className="usage-bar" aria-hidden><i className={tone} style={{ width: `${Math.min(100, pct)}%` }} /></span>
      {reset && <span className="plan-cell-reset" title={cell.resetsAt ? fullTime(cell.resetsAt) : undefined}>{reset}</span>}
    </span>
  );
}

/** One row: face, name, plan and chips, then the two window columns. A Claude account's row switches new runs to it. */
function Row({ row, now, onUse, busy }: { row: PlanRow; now: number; onUse?: (row: PlanRow) => void; busy: boolean }) {
  const chips = rowChips(row);
  const body = (
    <>
      <span className="plan-who">
        <RowFace row={row} size={28} />
        <span className="plan-id">
          <span className="plan-name">{row.name}</span>
          {row.plan && <span className="plan-plan">{row.plan}</span>}
          {chips.length > 0 && (
            <span className="plan-chips">
              {chips.map((c) => <span key={c.text} className={`plan-chip ${c.tone}`}>{c.text}</span>)}
            </span>
          )}
        </span>
      </span>
      <span className="plan-cells">
        <Cell cell={row.short} label="5h" now={now} />
        <Cell cell={row.long} label="Week" now={now} />
      </span>
    </>
  );
  const pick = !!onUse && !!row.accountId && !row.signedOut;
  const cls = `plan-row${row.inUse ? " on" : ""}${pick && !row.inUse ? " pick" : ""}`;
  if (!pick) return <li className={cls}><div className="plan-row-body">{body}</div></li>;
  return (
    <li className={cls}>
      <button type="button" className="plan-row-body" aria-pressed={row.inUse} disabled={busy}
        title={row.inUse ? "New runs use this account" : `Use ${row.letter} for new runs`} onClick={() => onUse!(row)}>{body}</button>
    </li>
  );
}

/** The head: "Plan usage", when it was updated, and the refresh button. */
export function PlanHead({ state }: { state: UsageState }) {
  const u = state.usage;
  return (
    <div className="plan-head">
      <h4>Plan usage</h4>
      <span className="plan-updated" title={u ? fullTime(u.fetchedAt) : undefined}>{u && !usageError(u) ? `Updated ${timeAgo(u.fetchedAt)}` : ""}</span>
      <button type="button" className="icon-btn plan-refresh" aria-label={state.loading ? "Refreshing plan usage" : "Refresh plan usage"} title="Refresh"
        disabled={state.loading} onClick={() => reloadAll(state)}>
        <RefreshIcon size={16} aria-hidden />
      </button>
    </div>
  );
}

const failed = (e: unknown) => toast((e as Error)?.message || "The board didn't answer. Try again.", { tone: "error" });

/**
 * The list: the note (only when it has something to say), the stale or error line, the rows and the runs line with
 * "Claude accounts ›". `board`: undefined without a board, null while its tickets load.
 */
export function PlanList({ state, rows, accounts, board, onAccounts, accountsRef }: {
  state: UsageState; rows: PlanRow[]; accounts: ClaudeAccountsState | null; board?: BoardRuns | null; onAccounts: () => void;
  accountsRef?: React.Ref<HTMLButtonElement>;
}) {
  const now = useNow();
  const [busy, setBusy] = useState(false);
  const error = usageError(state.usage);
  const stale = staleNote(state.usage);
  const note = noteText(rows, accounts, now);
  const claude = rows.filter((r) => r.bot === "claude");
  const others = rows.filter((r) => r.bot !== "claude");
  const use = (r: PlanRow) => {
    if (!accounts || !r.accountId || r.accountId === accounts.active || busy) return;
    const id = r.accountId;
    setBusy(true);
    api.claudeAccountUse(id)
      .then((next) => { setAccounts(next); toast(switchedText(next, id, switchWarning(rows, next, id))); })
      .catch(failed)
      .finally(() => setBusy(false));
  };
  return (
    <>
      {note && <p className="plan-note" role="status">{note}</p>}
      {error && <p className="usage-error">{error}</p>}
      {stale && <p className="usage-stale">{stale}</p>}
      {!state.usage && !claude.some((r) => r.short || r.long) && <p className="muted small">Loading…</p>}
      <ul className="plan-rows" aria-label="Plan usage per AI">
        {claude.map((r) => <Row key={r.key} row={r} now={now} onUse={claude.length > 1 ? use : undefined} busy={busy} />)}
        {others.length > 0 && <li className="plan-sep" aria-hidden />}
        {others.map((r) => <Row key={r.key} row={r} now={now} busy={false} />)}
      </ul>
      <div className="plan-foot">
        <span className="plan-runs">{board === undefined ? "" : board === null ? "Loading the board…" : runsLine(board, machine())}</span>
        <button type="button" ref={accountsRef} className="plan-link" onClick={onAccounts}>Claude accounts <ChevronRightIcon size={14} aria-hidden /></button>
      </div>
    </>
  );
}

/** Moves focus to the element when `on` turns true (the view that just opened). */
export function useFocusOn<T extends HTMLElement>(on: boolean) {
  const ref = useRef<T>(null);
  useEffect(() => { if (on) ref.current?.focus(); }, [on]);
  return ref;
}
