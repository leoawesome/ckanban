import { useCallback, useEffect, useRef, useState } from "react";
import { api, subscribe } from "../../lib/api";
import { fullTime } from "../../lib/time";
import { dollars, planOf, planPct, usdToPlanPct } from "../../lib/plan";
import type { PlanShareDetail, PlanWindowKind } from "../../lib/api/types/usage";
import { modelName, RUN_KIND_LABEL, tokenText, type TeammateUsage, type TicketUsage } from "./usage";
import { machine } from "../../lib/host";

/** A ticket's usage, reloaded when one of its runs reports a result. */
export function useTicketUsage(slug: string, ticketId: string) {
  const [usage, setUsage] = useState<TicketUsage | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Its huddles' teammates count too: reload when what they spent changes.
  const teammateCost = useRef(new Map<string, number>());
  const load = useCallback(() => {
    api.ticketUsage(slug, ticketId)
      .then((u) => {
        // What the teammates had spent when this was loaded: a huddle.updated with more reloads.
        teammateCost.current = new Map((u.teammates?.huddles ?? []).map((h) => [h.id, h.costUsd]));
        setUsage(u);
        setError(null);
      })
      .catch((e: Error) => setError(e.message || "Could not load usage"));
  }, [slug, ticketId]);
  useEffect(() => {
    setUsage(null);
    load();
  }, [load]);
  useEffect(() => subscribe((e) => {
    if (e.type === "activity" && e.profile === slug && e.id === ticketId && e.event?.type === "result") load();
    if (e.type === "huddle.updated" && e.profile === slug && e.huddle.hostTicket === ticketId) {
      const cost = e.huddle.participants.reduce((s, p) => s + (p.kind === "agent" ? p.costUsd ?? 0 : 0), 0);
      const seen = teammateCost.current.get(e.huddle.id) ?? 0;
      teammateCost.current.set(e.huddle.id, cost);
      if (seen !== cost) load();
    }
  }), [slug, ticketId, load]);
  return { usage, error, reload: load };
}

/** The ticket's share of one plan window kind (its 5-hour or weekly detail); null from an older server. */
const detail = (u: TicketUsage, kind: PlanWindowKind): PlanShareDetail | null => u.plans?.claude[kind] ?? null;

/** Its share of the plan, all its windows added up (helpers included); null while unknown. */
export const ticketPlan = (u: TicketUsage, kind: PlanWindowKind): number | null => detail(u, kind)?.total ?? null;

/** Why a % is missing, for tooltips. */
export function missingPctReason(u: TicketUsage): string {
  return u.windowError
    ? `No plan numbers yet: ${u.windowError}`
    : "No plan numbers for when this ticket ran yet. The board checks your plan every few minutes while tickets work.";
}

/** The ticket header chip and the phone sheet's row: "6% of 5-hour · 1.2% of week"; null while both are unknown. */
export function usageChipText(u: TicketUsage): string | null {
  const five = ticketPlan(u, "fiveHour");
  const week = ticketPlan(u, "week");
  if (five === null && week === null) return null;
  return `${planPct(five)} of 5-hour · ${planPct(week)} of week`;
}

/** The chip's hover: the same in plain words. */
export function usageChipTitle(u: TicketUsage): string {
  const five = ticketPlan(u, "fiveHour");
  const week = ticketPlan(u, "week");
  if (five === null && week === null) return missingPctReason(u);
  return `This ticket used ${planPct(five)} of your 5-hour plan window and ${planPct(week)} of your weekly plan, huddle helpers included. Estimated from this ${machine()}'s Claude activity. Open the Usage tab for each run.`;
}

/** The per-helper dollars, inside the pay-as-you-go fold. */
function TeammateLines({ teammates: t }: { teammates: TeammateUsage }) {
  const several = t.huddles.length > 1;
  return (
    <div className="usage-teammates">
      <b>Huddle helpers: {dollars(t.costUsd)}</b>
      {t.huddles.map((h) => (
        <div key={h.id} className="usage-teammates-huddle">
          {several && (
            <div className="muted small" title={fullTime(h.createdAt)}>
              Huddle of {when(h.createdAt)} · {dollars(h.costUsd)}
            </div>
          )}
          {h.teammates.map((m) => (
            <div key={m.handle} className="usage-teammate">
              <span>@{m.handle}{m.role && m.role !== m.handle ? <span className="muted"> · {m.role}</span> : null}</span>
              <span className="n">{dollars(m.costUsd)}</span>
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

const when = (iso: string) => new Date(iso).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

/** One of the two boxes: "6%" / "of your 5-hour plan window", a bar, and the share of the window going on now. */
function PlanBox({ d, label, missing }: { d: PlanShareDetail | null; label: string; missing: string }) {
  const total = d?.total ?? null;
  const now = d?.now ?? null;
  return (
    <div className="usage-stat usage-plan" title={total === null ? missing : undefined}>
      <b>{planPct(total)}</b>
      <span>{label}</span>
      <span className="usage-bar" aria-hidden><i className="info" style={{ width: `${Math.min(100, total ?? 0)}%` }} /></span>
      {now !== null && total !== null && Math.abs(now - total) >= 0.05 && (
        <span className="usage-plan-now">{planPct(now)} in the window going on now</span>
      )}
    </div>
  );
}

interface Row { key: string; label: string; title?: string; at: string | null; five: number | null; week: number | null; usd: number; usdTitle?: string }

export function UsagePanel({ usage, error }: { usage: TicketUsage | null; error: string | null }) {
  const [showUsd, setShowUsd] = useState(false);
  if (error && !usage) return <p className="usage-error">{error}</p>;
  if (!usage) return <p className="muted small">Loading…</p>;
  if (!usage.runs.length && !usage.teammates && !usage.sideCostUsd) {
    return <p className="muted small">No finished runs yet. Plan usage shows up here once Claude has worked on this ticket.</p>;
  }
  const missing = missingPctReason(usage);
  const five = detail(usage, "fiveHour");
  const week = detail(usage, "week");
  const rows: Row[] = usage.runs.slice().reverse().map((r, i) => ({
    key: `${r.startedAt}-${i}`, label: RUN_KIND_LABEL[r.kind] ?? r.kind, title: `Model: ${modelName(r.model)}`, at: r.startedAt,
    five: planOf(r.plans, "fiveHour"), week: planOf(r.plans, "week"), usd: r.costUsd, usdTitle: `${tokenText(r.tokens)} tokens`,
  }));
  const t = usage.teammates;
  if (t && t.huddles.length) {
    const helpers = t.huddles.reduce((n, h) => n + h.teammates.length, 0);
    rows.push({
      key: "helpers", label: `Huddle helpers${helpers ? ` (${helpers})` : ""}`, title: "The agents of this ticket's huddles. Your huddle replies are runs of this ticket, in their own rows.",
      at: t.huddles.map((h) => h.createdAt).sort().at(-1) ?? null,
      five: five ? five.helpers : null, week: week ? week.helpers : null, usd: t.costUsd,
    });
  }
  // Newest first; the helpers' row sits at its newest huddle.
  rows.sort((a, b) => (b.at ?? "").localeCompare(a.at ?? ""));
  if (usage.sideCostUsd) rows.push({
    key: "side", label: "Plain-words help", title: "Say it simpler and Help me understand answers. They are not part of Claude's conversation.", at: null,
    five: usdToPlanPct(usage.sideCostUsd, five?.pctPerUsd), week: usdToPlanPct(usage.sideCostUsd, week?.pctPerUsd), usd: usage.sideCostUsd,
  });
  return (
    <div className="ticket-usage">
      <div className="usage-stats usage-plans">
        <PlanBox d={five} label="of your 5-hour plan window" missing={missing} />
        <PlanBox d={week} label="of your weekly plan" missing={missing} />
      </div>
      <div className="usage-table-wrap">
      <table className="usage-table">
        <thead>
          <tr><th>Run</th><th>When</th><th className="n" title="Share of your 5-hour plan window">5-hour</th><th className="n" title="Share of your weekly plan">Week</th>
            {showUsd && <th className="n" title="What the same work would cost at pay-as-you-go prices">Cost</th>}</tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.key}>
              <td title={r.title}>{r.label}</td>
              <td title={r.at ? fullTime(r.at) : undefined}>{r.at ? when(r.at) : "–"}</td>
              <td className="n" title={r.five === null ? missing : undefined}>{planPct(r.five)}</td>
              <td className="n" title={r.week === null ? missing : undefined}>{planPct(r.week)}</td>
              {showUsd && <td className="n" title={r.usdTitle}>{dollars(r.usd)}</td>}
            </tr>
          ))}
        </tbody>
      </table>
      </div>
      <details className="usage-fold" open={showUsd} onToggle={(e) => setShowUsd((e.currentTarget as HTMLDetailsElement).open)}>
        <summary>Show what this would cost at pay-as-you-go prices</summary>
        <p className="usage-note">
          About {dollars(usage.totals.costUsd)} in total. Your plan doesn't charge this; it's only for comparison.
        </p>
        {t && t.huddles.length > 0 && <TeammateLines teammates={t} />}
      </details>
      <p className="usage-note" title={`Each share is this ticket's part of everything Claude Code did on this ${machine()} in that window, times how full the window got. Claude use elsewhere (claude.ai, other computers) isn't seen, so shares can come out a little high.`}>
        Estimated from this {machine()}'s Claude activity. Numbers are kept even when nobody opened the usage screen.
      </p>
    </div>
  );
}
