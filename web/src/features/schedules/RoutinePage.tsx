import { usePageScroll } from "../settings/pageScroll";
import { usePhoneDetail } from "../../app/PhonePage";
import { hashFor, parseHash } from "../../app/hash";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { api } from "../../lib/api";
import { LoadState } from "../../components/formParts";
import { ChevronLeftIcon, ChevronRightIcon } from "../../components/icons";
import { BoardMark, type BoardName } from "./boards";
import { runEnding, runTime } from "./runEnding";
import { usePhone } from "../../hooks/usePhone";
import "./routine.css";

// A job chip or automation card can open the page from inside a ticket.
// Move that ticket out of the way only on entry, before phone Back entries are added.
export function useRoutineEntry(slug: string, source: string | null | undefined, onEnter?: () => void) {
  // Not on a board change: that is a ticket of another board opening over the page.
  useLayoutEffect(() => {
    if (!onEnter || !parseHash().ticket) return;
    history.pushState({ ckBoard: slug }, "", hashFor(slug));
    onEnter();
  }, [source]);
}

export function RoutinePage({ title, item, action, head, list, children, back, empty }: {
  /** The page's name, for screen readers: on screen the tabs say it. */
  title: string;
  /** On a phone, the open item's name, beside the arrow back to the list. */
  item?: string;
  /** The tabs; a phone shows them over the list only. */
  head?: ReactNode;
  action: ReactNode; list: ReactNode; children: ReactNode; back?: () => void;
  /** Nothing to list: this one message in the middle, without New or the list. */
  empty?: ReactNode;
}) {
  const sharedHeader = usePhoneDetail(back ? item || title : undefined);
  const page = useRef<HTMLElement>(null);
  usePageScroll(page, JSON.stringify([title, !!back, item]));
  const scroll = useRef(0);
  const listRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (listRef.current) listRef.current.scrollTop = scroll.current;
  }, [!!back]);
  return <main ref={page} className="routine-page">
    <h2 className="sr-only">{title}</h2>
    {(!back || !sharedHeader) && <header>
      {back ? <>
        <button className="btn ghost" aria-label="Back to list" onClick={back}><ChevronLeftIcon size={20} aria-hidden /></button>
        <strong className="routine-item-name">{item}</strong>
      </> : <>{head}{!empty && <div className="routine-new">{action}</div>}</>}
    </header>}
    {empty ? <div className="routine-empty">{empty}</div> : <div className="routine-columns">
      {!back && <div ref={listRef} className="routine-list" onScroll={e => { scroll.current = e.currentTarget.scrollTop; }}>{list}</div>}
      {children && <div className="routine-content"><div className="routine-inner">{children}</div></div>}
    </div>}
  </main>;
}

/** A status word; `on`: it runs by itself, `bad`: it fails. */
function Status({ children, on, bad }: { children: string; on?: boolean; bad?: boolean }) {
  return <span className={`routine-pill${bad ? " bad" : on ? " on" : ""}`}>{children}</span>;
}

export function RoutineItem({ title, subtitle, status, on, bad, selected, onClick }: {
  title: string; subtitle: string; status?: string; on?: boolean; bad?: boolean; selected: boolean; onClick: () => void;
}) {
  return <button className="routine-item" aria-current={selected} onClick={onClick}>
    <strong>{title}</strong><span className="muted small">{subtitle}</span>
    {status && <Status on={on} bad={bad}>{status}</Status>}
    {/* On a phone only: the row opens a page of its own. */}
    <ChevronRightIcon size={16} className="routine-go" aria-hidden />
  </button>;
}

/** A run and the ticket it makes are a moment apart; schedules run at most once a minute. */
const NEWER_MS = 60_000;

type Page = Awaited<ReturnType<typeof api.routineTickets>>;

export function RoutineDetail({ slug, board, on, bad, kind, id, name, status, subtitle, actions, last, lastFiredAt, next, history, setup, issue, onOpenTicket, refresh }: {
  /** The item's own board: its slug, and its name as shown. */
  slug: string; board?: BoardName; on?: boolean; bad?: boolean; kind: "loop" | "schedule"; id: string; name: string; status: string; subtitle: ReactNode;
  actions: ReactNode; last: string;
  /** Schedules only: when it last ran, to say that its newest runs made no ticket. */
  lastFiredAt?: string | null;
  next: string; history: ReactNode; setup: ReactNode; issue?: ReactNode;
  onOpenTicket: (id: string) => void; refresh: unknown;
}) {
  const [tab, setTab] = useState(0);
  const [offset, setOffset] = useState(0);
  const [page, setPage] = useState<Page>();
  const [error, setError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let stale = false;
    setError(null);
    api.routineTickets(slug, kind, id, offset).then(result => {
      if (stale) return;
      if (offset && offset >= result.total) setOffset(0);
      else setPage(result);
    }).catch(e => { if (!stale) setError(e.message); });
    return () => { stale = true; };
  }, [slug, kind, id, offset, refresh, retry]);
  const move = (to: number) => { setPage(undefined); setOffset(to); };
  const loop = kind === "loop";
  const historyTab = useRef<HTMLButtonElement>(null);
  // A quiet run that finds nothing removes its ticket and leaves a line in History. The newest ticket stands first on
  // the first page only.
  const noTicket = !!page && !offset && !!lastFiredAt &&
    (!page.total || Date.parse(lastFiredAt) - Date.parse(page.tickets[0]?.createdAt) > NEWER_MS);
  const seeHistory = () => { setTab(1); historyTab.current?.focus(); };
  // On a phone the bar above has the name (RoutinePage), so the page keeps it for screen readers only.
  const phone = usePhone();
  const pill = <Status on={on} bad={bad}>{status}</Status>;
  return <>
    {phone ? <h2 className="sr-only">{name}</h2> : <div className="routine-line"><h2>{name}</h2>{pill}</div>}
    <div className="muted routine-sub">{board && <BoardMark board={board} />}{phone && pill}<span>{subtitle}</span></div>
    <div className="routine-actions">{actions}</div>
    <div className="routine-stats">
      <div><small>Last {loop ? "check" : "run"}</small><strong>{last}</strong></div>
      <div><small>Next {loop ? "check" : "run"}</small><strong>{next}</strong></div>
      <div><small>Tickets created</small><strong>{page?.total ?? "…"}</strong></div>
    </div>
    {issue}
    <div className="tabs">{["Tickets", loop ? "Last check" : "History", "Setup"].map((label, i) =>
      <button key={label} ref={i === 1 ? historyTab : undefined} className={i === tab ? "active" : ""} aria-pressed={i === tab} onClick={() => setTab(i)}>{label}</button>)}</div>
    {tab === 2 ? setup : tab === 1 ? history : <>
      <div className="routine-line"><h3>Created tickets</h3><small>Newest first</small></div>
      {error || !page ? <LoadState error={error} onRetry={() => setRetry(n => n + 1)} rows={2} /> :
        <>
        {noTicket && <p className="muted">Newer checks made no ticket. <button className="link-btn" onClick={seeHistory}>See History</button>.</p>}
        {!page.total ? !noTicket && <p className="muted">No tickets created yet.</p> : <div className="routine-runs">
          {page.tickets.map(t => {
            const end = runEnding(t);
            return <button key={t.id} className="routine-link" onClick={() => onOpenTicket(t.id)}>
              <small>{runTime(t.createdAt)}</small>
              <span className={`routine-pill routine-end ${end.tone}`}>{end.text}</span>
              <strong>{t.title}</strong>
              {/* An AI wrote it: plain text only. */}
              {t.result && <span className="routine-result">{t.result}</span>}
            </button>;
          })}
          {(offset > 0 || page.total > page.tickets.length) && <div className="routine-line routine-pager">
            <button className="btn" disabled={!offset} onClick={() => move(Math.max(0, offset - 20))}>Previous</button>
            {offset + 1} to {offset + page.tickets.length} of {page.total}
            <button className="btn" disabled={offset + page.tickets.length >= page.total} onClick={() => move(offset + page.tickets.length)}>Next</button>
          </div>}
        </div>}
        </>}
    </>}
  </>;
}

// Retain the previous page during live refresh and ignore superseded reads.
// The server may move the offset to follow a selection or a shortened list.
export function useRoutinePage<T extends { offset: number }>(
  key: string, refresh: unknown, read: (offset: number) => Promise<T>, enabled = true,
) {
  const [page, setPage] = useState<T>();
  const [loadedKey, setLoadedKey] = useState<string>();
  const [failed, setFailed] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const offset = useRef(0);
  const seq = useRef(0);
  const manual = useRef(false);
  const load = async (retry = false) => {
    if (retry && manual.current) return;
    manual.current = retry;
    setRetrying(retry);
    const id = ++seq.current;
    try {
      const data = await read(offset.current);
      if (seq.current !== id) return;
      offset.current = data.offset;
      setPage(data);
      setLoadedKey(key);
      setFailed(false);
    } catch {
      if (seq.current === id) setFailed(true);
    } finally {
      if (seq.current === id) { setRetrying(false); manual.current = false; }
    }
  };
  const [turn, setTurn] = useState(0);
  useLayoutEffect(() => {
    if (enabled) void load();
    return () => { seq.current++; };
  }, [key, refresh, turn, enabled]);
  return {
    page, current: loadedKey === key, load, failed, retrying, retry: () => load(true),
    /** Reads again for whatever is shown now (a load kept by an older render would read what was shown then). */
    refresh() { setTurn(n => n + 1); },
    move(to: number) { offset.current = to; setTurn(n => n + 1); },
  };
}

export function Pager({ page, move, label }: {
  page?: { offset: number; total: number; rows: unknown[] }; move: (offset: number) => void; label: string;
}) {
  const ref = useRef<HTMLElement>(null);
  const moving = useRef(false);
  useLayoutEffect(() => {
    if (!moving.current) return;
    moving.current = false;
    // The triggering button may now be disabled. Keep both directions within reach.
    const range = ref.current?.querySelector<HTMLElement>("[aria-live]");
    range?.focus({ preventScroll: true });
    ref.current?.scrollIntoView?.({ block: "center" });
  }, [page]);
  if (!page || page.total <= 20) return null;
  const { offset, rows, total } = page;
  const go = (to: number) => { moving.current = true; move(to); };
  return <nav ref={ref} aria-label={label} className="routine-line routine-pager">
    <button type="button" className="btn" disabled={!offset} onClick={() => go(offset - 20)}>Previous</button>
    <small tabIndex={-1} aria-live="polite">{offset + 1} to {offset + rows.length} of {total}</small>
    <button type="button" className="btn" disabled={offset + rows.length >= total} onClick={() => go(offset + rows.length)}>Next</button>
  </nav>;
}

type ListRead = { failed: boolean; retrying: boolean; retry: () => void };

export function ListFeedback({ name, read, loaded }: { name: string; read: ListRead; loaded: boolean }) {
  const retry = () => {
    if (read.retrying) return;
    document.getElementById(`schedule-${name}`)?.focus();
    read.retry();
  };
  if (!read.failed && !read.retrying) {
    return loaded ? null : <LoadState onRetry={retry} rows={2} className="sched-loading" />;
  }
  return (
    <div className="load-banner err">
      <span role="status">{read.retrying ? `Retrying ${name}…${loaded ? " Results may be out of date." : ""}` :
        loaded ? `Couldn't refresh ${name}. Results may be out of date.` : `Couldn't load ${name}.`}</span>
      <button type="button" className="btn small" aria-label={`Retry ${name}`} aria-disabled={read.retrying}
        onClick={retry}>Retry</button>
    </div>
  );
}
