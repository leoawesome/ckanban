import { useCallback, useEffect, useRef, useState } from "react";
import { api, subscribe } from "../../lib/api";
import { fullTime } from "../../lib/time";
import { dollars, planOf, planPct, usdToPlanPct } from "../../lib/plan";
import type { PlanShareDetail, PlanWindowKind } from "../../lib/api/types/usage";
import { modelName, RUN_KIND_LABEL, tokenText, type TeammateUsage, type TicketUsage } from "./usage";
import { machine } from "../../lib/host";
import { AI_NAMES, type ProviderId } from "../../lib/models";

/** Whose plan numbers a ticket's usage spots show: Claude's, Codex's own plan reports, or none (Gemini and Grok don't
 *  report plan usage to the board yet). */
export type UsagePlan = "claude" | "codex" | null;
export const usagePlanOf = (ai: ProviderId): UsagePlan => (ai === "claude" ? "claude" : ai === "codex" ? "codex" : null);

/** The reason an AI's tickets show no plan usage, in plain words. */
export const noPlanText = (ai: ProviderId): string => `${AI_NAMES[ai]} doesn't report plan usage to the board yet.`;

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

/** The ticket's share of one plan window kind (its 5-hour or weekly detail); null from an older server, or for Codex
 *  when no run reported its plan. Codex has only the total (its own reports know nothing of "now" or helpers). */
const detail = (u: TicketUsage, kind: PlanWindowKind, plan: "claude" | "codex" = "claude"): PlanShareDetail | null => {
  if (plan === "claude") return u.plans?.claude[kind] ?? null;
  const c = u.plans?.codex?.[kind];
  return c ? { now: null, total: c.total, helpers: 0, window: null, pctPerUsd: null } : null;
};

/** Its share of the plan, all its windows added up (helpers included); null while unknown. */
export const ticketPlan = (u: TicketUsage, kind: PlanWindowKind, plan: "claude" | "codex" = "claude"): number | null => detail(u, kind, plan)?.total ?? null;

/** Why a Codex % is missing. */
const CODEX_MISSING = "Codex hasn't reported its plan during this ticket's runs yet.";

/** Why a % is missing, for tooltips. */
export function missingPctReason(u: TicketUsage): string {
  return u.windowError
    ? `No plan numbers yet: ${u.windowError}`
    : "No plan numbers for when this ticket ran yet. The board checks your plan every few minutes while tickets work.";
}

/** The ticket header chip and the phone sheet's row: "6% of 5-hour · 1.2% of week" (Codex: "2% of Codex 5-hour ·
 *  0% of week"); "Not reported by Gemini" for an AI with no plan numbers; null while both are unknown. */
export function usageChipText(u: TicketUsage, ai: ProviderId = "claude"): string | null {
  const plan = usagePlanOf(ai);
  if (!plan) return `Not reported by ${AI_NAMES[ai]}`;
  const five = ticketPlan(u, "fiveHour", plan);
  const week = ticketPlan(u, "week", plan);
  if (five === null && week === null) return null;
  return `${planPct(five)} of ${plan === "codex" ? "Codex " : ""}5-hour · ${planPct(week)} of week`;
}

/** The chip's hover: the same in plain words. */
export function usageChipTitle(u: TicketUsage, ai: ProviderId = "claude"): string {
  const plan = usagePlanOf(ai);
  if (!plan) return `${noPlanText(ai)} Open the Usage tab for its runs.`;
  const five = ticketPlan(u, "fiveHour", plan);
  const week = ticketPlan(u, "week", plan);
  if (plan === "codex") {
    if (five === null && week === null) return CODEX_MISSING;
    return `This ticket used about ${planPct(five)} of your Codex 5-hour window and ${planPct(week)} of its weekly window, from Codex's own plan reports. Open the Usage tab for each run.`;
  }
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

/** A Codex ticket's Usage tab: its share of Codex's own plan windows, per run, from the plan reports Codex sends. */
function CodexUsage({ usage }: { usage: TicketUsage }) {
  const rows = usage.runs.slice().reverse().map((r, i) => ({
    key: `${r.startedAt}-${i}`, label: RUN_KIND_LABEL[r.kind] ?? r.kind, at: r.startedAt,
    five: planOf(r.plans, "fiveHour", "codex"), week: planOf(r.plans, "week", "codex"),
  }));
  return (
    <div className="ticket-usage">
      <div className="usage-stats usage-plans">
        <PlanBox d={detail(usage, "fiveHour", "codex")} label="of your Codex 5-hour window" missing={CODEX_MISSING} />
        <PlanBox d={detail(usage, "week", "codex")} label="of your Codex weekly window" missing={CODEX_MISSING} />
      </div>
      <div className="usage-table-wrap">
      <table className="usage-table">
        <thead>
          <tr><th>Run</th><th>When</th><th className="n" title="Share of your Codex 5-hour window">5-hour</th><th className="n" title="Share of your Codex weekly window">Week</th></tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.key}>
              <td>{r.label}</td>
              <td title={r.at ? fullTime(r.at) : undefined}>{r.at ? when(r.at) : "–"}</td>
              <td className="n" title={r.five === null ? CODEX_MISSING : undefined}>{planPct(r.five)}</td>
              <td className="n" title={r.week === null ? CODEX_MISSING : undefined}>{planPct(r.week)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      </div>
      <p className="usage-note">
        From Codex's own plan reports. Codex counts everything on your Codex account during a run and reports whole
        percents, so a short run can show 0% and a busy time can come out high.
      </p>
    </div>
  );
}

/** The Usage tab. `ai`: the ticket's AI; Codex shows its own plan share, Gemini and Grok the plain reason. */
export function UsagePanel({ usage, error, ai = "claude" }: { usage: TicketUsage | null; error: string | null; ai?: ProviderId }) {
  const [showUsd, setShowUsd] = useState(false);
  const plan = usagePlanOf(ai);
  if (!plan) return <p className="usage-off">{noPlanText(ai)} When it does, this ticket's share shows here.</p>;
  if (error && !usage) return <p className="usage-error">{error}</p>;
  if (!usage) return <p className="muted small">Loading…</p>;
  if (!usage.runs.length && !usage.teammates && !usage.sideCostUsd) {
    return <p className="muted small">No finished runs yet. Plan usage shows up here once {AI_NAMES[ai]} has worked on this ticket.</p>;
  }
  if (plan === "codex") return <CodexUsage usage={usage} />;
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
