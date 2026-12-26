import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronLeftIcon, ChevronRightIcon, RefreshIcon } from "../../components/icons";
import { useBackEntry } from "../../app/backEntry";
import { useOwnerName } from "../../hooks/botNames";
import { useNow } from "../../hooks/useNow";
import { usePhone } from "../../hooks/usePhone";
import { refreshPlanTotals } from "../../hooks/usePlanTotals";
import { api } from "../../lib/api";
import type { PlanSessions as Answer, PlanUsePart, PlanUseRow } from "../../lib/api/types/usage";
import { machine } from "../../lib/host";
import { useLayer } from "../../lib/layers";
import { planPct } from "../../lib/plan";
import { fullTime, timeAgo } from "../../lib/time";
import { estimateNote, noUse, restWords, rowKey, rowTitle, rowUnder, sessionDay, sessionSpan } from "./planUse";

type Ready = Extract<Answer, { ready: true }>;
/** What a row opens: a ticket, a quick chat or a teammate's chat on the Chat page. */
export type UseTarget = Pick<PlanUseRow, "kind" | "board" | "id" | "bot">;

/** Rows at first, and how many "Show more" adds. */
const FIRST = 5;
const MORE = 20;
/** The most rows the server gives at once. Nobody works on more tickets in 5 hours; past it the list shortens to this on the next update. */
const MOST = 200;
/** The session going on now is asked again this often while the view is open. */
const EVERY_MS = 30_000;
/** The board reads its logs once after it starts: ask again this soon until that is done. */
const SOON_MS = 2_000;

/**
 * "What used the 5 hours": one 5-hour session of Claude's limit, its tickets and chats by size, with arrows to the
 * sessions of the last 7 days. It covers the usage popup or the phone's Menu; Esc and Back return there (`onBack`).
 */
export function PlanSessions({ onBack, onOpen }: { onBack: () => void; onOpen: (to: UseTarget) => void }) {
  const phone = usePhone();
  const names = useOwnerName();
  const now = useNow();
  const [data, setData] = useState<Ready | null>(null);
  /** The session on screen (null: the one going on now). */
  const [at, setAt] = useState<string | null>(null);
  const [busy, setBusy] = useState<"load" | "fresh" | "more" | null>("load");
  const [failed, setFailed] = useState<{ text: string; retry: () => void } | null>(null);
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const root = useRef<HTMLDivElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  /** Only the newest request may change the screen. */
  const turn = useRef(0);
  const soon = useRef<ReturnType<typeof setTimeout>>(undefined);
  const shown = data?.rows.length ?? 0;

  useLayer(onBack);
  useBackEntry(phone, onBack);
  useEffect(() => {
    // The view starts at its top, also when the Menu was scrolled down.
    root.current?.closest(".usage-pop, .menu-content")?.scrollTo?.(0, 0);
    back.current?.focus({ preventScroll: true });
    return () => {
      turn.current++;
      clearTimeout(soon.current);
    };
  }, []);

  const load = useCallback((session: string | null, o: { rows?: number; quiet?: boolean; fresh?: boolean } = {}) => {
    const mine = ++turn.current;
    clearTimeout(soon.current);
    if (!o.quiet) setBusy(o.fresh ? "fresh" : "load");
    api.planSessions(session, { limit: Math.min(MOST, Math.max(FIRST, o.rows ?? 0)), fresh: o.fresh }).then((a) => {
      if (mine !== turn.current) return;
      setFailed(null);
      if (!a.ready) {
        soon.current = setTimeout(() => load(session, o), SOON_MS);
        return;
      }
      setData(a);
      setAt(session);
      setBusy(null);
      if (o.fresh) refreshPlanTotals(true);
    }, (e: Error & { status?: number }) => {
      if (mine !== turn.current) return;
      // It became older than 7 days while the view was open.
      if (e.status === 404 && session) return load(null);
      setBusy(null);
      setFailed({
        text: e.status === 404 ? "The board can show this after its next restart." : `Couldn't load what used the 5 hours: ${e.message}`,
        retry: () => load(session, { ...o, quiet: false }),
      });
    });
  }, []);
  useEffect(() => load(null), [load]);

  // Keeps up while the session goes on. A finished one no longer changes.
  const keepUp = useRef(() => {});
  keepUp.current = () => {
    if (at === null && data && !busy && !document.hidden) load(null, { rows: shown, quiet: true });
  };
  useEffect(() => {
    const timer = setInterval(() => keepUp.current(), EVERY_MS);
    const seen = () => keepUp.current();
    document.addEventListener("visibilitychange", seen);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", seen);
    };
  }, []);

  const go = (to: string | null | undefined) => {
    if (!to || busy === "load") return;
    setOpen(new Set());
    load(to === "now" ? null : to);
  };
  const more = () => {
    const mine = ++turn.current;
    setBusy("more");
    api.planSessions(at, { offset: shown, limit: MORE }).then((a) => {
      if (mine !== turn.current) return;
      setBusy(null);
      setFailed(null);
      if (!a.ready) return;
      setData((d) => {
        if (!d || d.session?.id !== a.session?.id) return a;
        // A row that grew since the first page can come twice.
        const have = new Set(d.rows.map(rowKey));
        return { ...d, total: a.total, rows: [...d.rows, ...a.rows.filter((r) => !have.has(rowKey(r)))] };
      });
    }, (e: Error) => {
      if (mine !== turn.current) return;
      setBusy(null);
      setFailed({ text: `Couldn't load more: ${e.message}`, retry: more });
    });
  };
  const toggle = (key: string) => setOpen((o) => {
    const next = new Set(o);
    if (!next.delete(key)) next.add(key);
    return next;
  });

  const s = data?.session ?? null;
  const left = data ? data.total - shown : 0;
  const idle = !!data && (!s || (data.known && !data.total && !data.rest?.percent));
  return (
    <div ref={root} className="plan-use">
      <div className="plan-head">
        <button ref={back} type="button" className="icon-btn plan-use-back" aria-label="Back to plan usage" title="Back" onClick={onBack}>
          <ChevronLeftIcon size={16} aria-hidden />
        </button>
        <h4>What used the 5 hours</h4>
        <span className="plan-updated" title={s ? fullTime(s.seenAt) : undefined}>{s?.current ? `Updated ${timeAgo(s.seenAt)}` : ""}</span>
        <button type="button" className={`icon-btn plan-refresh${busy === "fresh" ? " is-busy" : ""}`} aria-label={busy === "fresh" ? "Refreshing" : "Refresh"} title="Refresh"
          disabled={!!busy || !data} onClick={() => load(at, { rows: shown, fresh: true })}>
          <RefreshIcon size={16} aria-hidden />
        </button>
      </div>
      <div className="plan-use-when">
        {/* aria-disabled, not disabled: the keyboard stays on the arrow at the last session. */}
        <button type="button" className="icon-btn" aria-label="Earlier 5 hours" title="Earlier 5 hours" aria-disabled={!data?.earlier} onClick={() => go(data?.earlier)}>
          <ChevronLeftIcon size={16} aria-hidden />
        </button>
        <p aria-live="polite">
          <b>{s ? sessionDay(s, now) : "Now"}</b>
          <span>{s ? sessionSpan(s) : data ? "No 5 hours going on" : "Loading…"}</span>
        </p>
        <button type="button" className="icon-btn" aria-label="Later 5 hours" title="Later 5 hours" aria-disabled={!data?.later} onClick={() => go(data?.later)}>
          <ChevronRightIcon size={16} aria-hidden />
        </button>
      </div>
      {failed && (
        <div className="banner error inline load-error" role="alert">
          <span>{failed.text} <button type="button" className="link-btn" onClick={failed.retry}>Retry</button></span>
        </div>
      )}
      <div className={`plan-use-body${busy === "load" && data ? " is-loading" : ""}`} aria-busy={busy === "load"}>
        {!data && !failed && (
          <div role="status" aria-label="Loading what used the 5 hours">
            {Array.from({ length: FIRST }, (_, i) => <div key={i} className="plan-use-ghost" aria-hidden><i /><i /></div>)}
          </div>
        )}
        {idle && <p className="plan-use-none">{s ? noUse(s, machine()) : "Nothing is using Claude's 5-hour limit now. The next 5 hours start with the next message."}</p>}
        {data && s && !data.known && (
          <p className="plan-use-none">{s.current ? "What each ticket used isn't known yet. It shows here within a few minutes." : "What each ticket used in these 5 hours isn't known."}</p>
        )}
        {data && s && data.known && !idle && (
          <ul className="plan-use-list" aria-label="Tickets and chats, biggest share first">
            {data.rows.map((r) => {
              const key = rowKey(r);
              return <UseRow key={key} row={r} title={rowTitle(r, names)} biggest={data.biggest} open={open.has(key)} onToggle={() => toggle(key)} onOpen={onOpen} />;
            })}
            {left > 0 && (
              <li>
                <button type="button" className="btn plan-use-more" disabled={!!busy} onClick={more}>{busy === "more" ? "Loading…" : `Show ${Math.min(left, MORE)} more`}</button>
              </li>
            )}
            {data.rest && (
              <li className="plan-use-row rest">
                <span className="plan-use-text">
                  <span className="plan-use-title">Everything else on this {machine()}</span>
                  {data.rest.kinds.length > 0 && <span className="plan-use-sub">{restWords(data.rest.kinds)}</span>}
                </span>
                <b>{planPct(data.rest.percent)}</b>
              </li>
            )}
          </ul>
        )}
        {data && s && data.known && !idle && <p className="plan-use-note">{estimateNote(s.current)}</p>}
      </div>
    </div>
  );
}

function UseRow({ row, title, biggest, open, onToggle, onOpen }: {
  row: PlanUseRow; title: string; biggest: number; open: boolean; onToggle: () => void; onOpen: (to: UseTarget) => void;
}) {
  const parts = row.parts.length > 0;
  const part = (p: PlanUsePart) => (
    <li key={p.id}>
      <button type="button" className="plan-use-row part" title={p.own ? "Open the main ticket" : "Open the task"} onClick={() => onOpen({ kind: "ticket", board: row.board, id: p.id, bot: null })}>
        <span aria-hidden />
        <span className="plan-use-text">
          <span className="plan-use-title">{p.own ? "Open the main ticket" : p.title}</span>
          {(p.own || p.working) && (
            <span className="plan-use-sub">{p.own && "Its own work"}{p.own && p.working && " · "}{p.working && <em>Working</em>}</span>
          )}
        </span>
        <b>{planPct(p.percent)}</b>
      </button>
    </li>
  );
  return (
    <li>
      <button type="button" className="plan-use-row" aria-expanded={parts ? open : undefined}
        title={parts ? undefined : row.kind === "ticket" ? "Open the ticket" : "Open the chat"} onClick={() => (parts ? onToggle() : onOpen(row))}>
        {parts ? <ChevronRightIcon size={14} aria-hidden /> : <span aria-hidden />}
        <span className="plan-use-text">
          <span className="plan-use-title">{title}</span>
          <span className="plan-use-sub">{rowUnder(row)}{row.working && <> · <em>Working</em></>}</span>
        </span>
        <b>{planPct(row.percent)}</b>
        <span className="usage-bar" aria-hidden><i style={{ width: `${biggest > 0 ? Math.min(100, (row.percent / biggest) * 100) : 0}%` }} /></span>
      </button>
      {parts && open && <ul className="plan-use-parts" aria-label={`Parts of ${title}`}>{row.parts.map(part)}</ul>}
    </li>
  );
}
