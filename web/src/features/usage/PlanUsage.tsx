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

/** One limit on one line: label, bar, % and when it resets. With `onUse` the line is a button that opens what used it. */
function Line({ cell, now, onUse, useLink }: { cell: PlanCell; now: number; onUse?: () => void; useLink?: RefObject<HTMLButtonElement> }) {
  const pct = Math.round(cell.percent);
  const reset = cellReset(cell, now);
  const body = (
    <>
      <span className="plan-label">{cell.label}{onUse && <ChevronRightIcon size={12} aria-hidden />}</span>
      <span className="usage-bar" aria-hidden><i className={usageTone(pct)} style={{ width: `${Math.min(100, pct)}%` }} /></span>
      <b>{pct}%</b>
      <span className="plan-reset" title={cell.resetsAt ? fullTime(cell.resetsAt) : undefined}>{reset}</span>
    </>
  );
  const cls = `usage-plan-line${pct >= 100 ? " full" : ""}`;
  if (!onUse) return <span className={cls}>{body}</span>;
  return (
    <button ref={useLink} type="button" className={`${cls} plan-use-link`} title="What used the 5 hours" onClick={onUse}>
      {body}<span className="sr-only">What used the 5 hours</span>
    </button>
  );
}

function Row({ row, now, onUse, useLink }: { row: PlanRow; now: number; onUse?: () => void; useLink?: RefObject<HTMLButtonElement> }) {
  const chips = rowChips(row);
  return (
    <li className="plan-row">
      <span className="plan-name">{row.name}</span>
      <span className="plan-lines">
        {row.short && <Line cell={row.short} now={now} onUse={onUse} useLink={useLink} />}
        {row.long && <Line cell={row.long} now={now} />}
        {!row.short && !row.long && <span className="plan-plan">No numbers yet</span>}
        {row.plan && <span className="plan-plan">{row.plan}</span>}
        {chips.length > 0 && (
          <span className="plan-chips">
            {chips.map((c) => <span key={c.text} className={`plan-chip ${c.tone}`}>{c.text}</span>)}
          </span>
        )}
      </span>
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

export function PlanList({ state, rows, board, onUse, useLink }: {
  state: UsageState; rows: PlanRow[]; board?: BoardRuns | null;
  /** Opens "What used the 5 hours" (PlanSessions.tsx): a click on Claude's 5h line. */
  onUse: () => void;
  useLink?: RefObject<HTMLButtonElement>;
}) {
  const now = useNow();
  const error = usageError(state.usage);
  const stale = staleNote(state.usage);
  const note = noteText(rows, now, state.plan);
  const claude = rows.filter((r) => r.bot === "claude");
  return (
    <>
      {note && <p className="plan-note" role="status">{note}</p>}
      {error && <p className="usage-error">{error}</p>}
      {stale && <p className="usage-stale">{stale}</p>}
      {!state.usage && !claude.some((r) => r.short || r.long) && <p className="muted small">Loading…</p>}
      {rows.some((r) => r.short || r.long) && <p className="plan-resets">Resets</p>}
      <ul className="plan-rows" aria-label="Plan usage per AI">
        {rows.map((r) => <Row key={r.key} row={r} now={now} {...(r.bot === "claude" ? { onUse, useLink } : {})} />)}
      </ul>
      <div className="plan-foot">
        <span className="plan-runs">{board === undefined ? "" : board === null ? "Loading the board…" : runsLine(board, machine())}</span>
      </div>
    </>
  );
}
