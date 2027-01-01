import type { RefObject } from "react";
import { ChevronRightIcon, RefreshIcon } from "../../components/icons";
import { fullTime, timeAgo } from "../../lib/time";
import { machine } from "../../lib/host";
import { useNow } from "../../hooks/useNow";
import type { UsageState } from "../../hooks/useUsage";
import { aiRemoved, reloadProviders, useProviders } from "../../hooks/useProviders";
import { cellReset, claudeRows, foldMeters, meterPercent, meterSays, meterText, meterTip, noteText, otherRows, rowChips, runsLine, settleRows, usageAlert, type PlanCell, type PlanRow } from "./planRows";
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

export function usePlanRows(state: UsageState): { rows: PlanRow[] } {
  const providers = useProviders();
  // Every 30s, so a window whose reset time passes flips to "Reset, updating" without a reload.
  const now = useNow();
  return { rows: settleRows([...(aiRemoved(providers, "claude") ? [] : claudeRows(state.usage, state.plan)), ...otherRows(providers, now)], now) };
}

/** "Claude is full" for the phone Menu tab's dot and name; null while no plan is full. */
export function useUsageAlert(state: UsageState): string | null {
  return usageAlert(usePlanRows(state).rows);
}

export const reloadAll = (state: UsageState) => { state.load(); reloadProviders(); };

export function UsageMeters({ rows, onOpen, open, max }: { rows: PlanRow[]; onOpen: () => void; open: boolean; /** About how many to draw, where there is little room: "+1" is no narrower than the one it hides, so that one shows. */ max?: number }) {
  const now = useNow();
  const { shown, more } = foldMeters(rows, max && (foldMeters(rows, max).more === 1 ? max + 1 : max));
  if (!shown.length) return null;
  const says = `Plan usage: ${shown.map(meterSays).join("; ")}${more ? `; and ${more} more` : ""}`;
  return (
    <div className="plan-meters" role="group" aria-label={says}>
      {shown.map((r) => {
        const tip = meterTip(r, now);
        const tone = usageTone(meterPercent(r) ?? 0);
        const id = `meter-tip-${r.key.replace(/\W/g, "-")}`;
        return (
          <span key={r.key} className="plan-meter-wrap">
            <button type="button" className={`plan-meter ${tone}`} aria-haspopup="dialog" aria-expanded={open}
              aria-label={meterSays(r)} aria-describedby={id} onClick={onOpen}>
              {r.name} {meterText(r)}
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

function Row({ row, now }: { row: PlanRow; now: number }) {
  const chips = rowChips(row);
  const body = (
    <>
      <span className="plan-who">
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
  return <li className="plan-row"><div className="plan-row-body">{body}</div></li>;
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

export function PlanList({ state, rows, board, onUse, useLink }: {
  state: UsageState; rows: PlanRow[]; board?: BoardRuns | null;
  /** Opens "What used the 5 hours" (PlanSessions.tsx). */
  onUse: () => void;
  useLink?: RefObject<HTMLButtonElement>;
}) {
  const now = useNow();
  const error = usageError(state.usage);
  const stale = staleNote(state.usage);
  const note = noteText(rows, now, state.plan);
  const claude = rows.filter((r) => r.bot === "claude");
  const others = rows.filter((r) => r.bot !== "claude");
  return (
    <>
      {note && <p className="plan-note" role="status">{note}</p>}
      {error && <p className="usage-error">{error}</p>}
      {stale && <p className="usage-stale">{stale}</p>}
      {!state.usage && !claude.some((r) => r.short || r.long) && <p className="muted small">Loading…</p>}
      <ul className="plan-rows" aria-label="Plan usage per AI">
        {claude.map((r) => <Row key={r.key} row={r} now={now} />)}
        <li>
          <button ref={useLink} type="button" className="plan-use-link" onClick={onUse}>
            <span>What used the 5 hours</span><ChevronRightIcon size={14} aria-hidden />
          </button>
        </li>
        {others.length > 0 && <li className="plan-sep" aria-hidden />}
        {others.map((r) => <Row key={r.key} row={r} now={now} />)}
      </ul>
      <div className="plan-foot">
        <span className="plan-runs">{board === undefined ? "" : board === null ? "Loading the board…" : runsLine(board, machine())}</span>
      </div>
    </>
  );
}
