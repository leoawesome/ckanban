import { useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import { api, onReconnect, subscribe, type ActivityPage, type WorkingItem } from "../../lib/api";
import { filters, type Filter, type HistoryList } from "./history";
import { Rows, Working, type Actions } from "./Rows";
import { Rules } from "./Sent";

const empty = {
  all: "When a teammate finishes a ticket, looks around or sends a message, it shows here.",
  sent: "No teammate has sent a message.", look: "No teammate has looked around.",
  finished: "No teammate has finished a ticket.", scheduled: "No scheduled work has run.",
  learned: "Dreaming has not learned anything yet.",
};

export function Activity(props: Actions & { list: HistoryList; choose(kind: Filter): void }) {
  const { list, choose } = props;
  const { kind } = list;
  const scroll = useRef<HTMLDivElement>(null);
  const end = useRef<HTMLButtonElement>(null);
  const latest = useRef(props);
  latest.current = props;
  const actions = useMemo<Actions>(() => ({
    onOpenTicket: (board, id) => latest.current.onOpenTicket(board, id),
    onOpenChat: bot => latest.current.onOpenChat(bot),
    onDream: date => latest.current.onDream(date),
  }), []);
  const [, draw] = useReducer(n => n + 1, 0);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<"first" | "more" | null>(null);
  const [workFailed, workError] = useState(false);
  const [fresh, setFresh] = useState(false);
  const pending = useRef<{ page?: ActivityPage; work?: WorkingItem[] }>({});
  const load = useRef((_more = false) => {});
  const refreshWork = useRef(() => {});

  function accept() {
    const { page, work } = pending.current;
    if (page) list.merge(page);
    if (work) list.working = work;
    pending.current = {};
    setFresh(false);
    draw();
  }

  useLayoutEffect(() => {
    const el = scroll.current!;
    el.scrollTop = list.top;

    return () => { list.top = el.scrollTop; };
  }, [list]);
  useLayoutEffect(() => {
    const bar = scroll.current?.querySelector<HTMLElement>(".activity-filters");
    const active = bar?.querySelector<HTMLElement>("[aria-pressed=true]");
    if (bar && active) bar.scrollLeft = active.offsetLeft + (active.offsetWidth - bar.clientWidth) / 2;
  }, [list, list.loaded]);
  useEffect(() => {
    let gone = false, refreshing = false, paging = false, checking = false;
    const down = () => list.loaded && (scroll.current?.scrollTop ?? 0) > 0;
    refreshWork.current = async () => {
      if (checking) return;
      checking = true;
      try {
        const response = await api.activity();
        if (gone) return;
        const items = response.items.filter(i => i.state === "working" || i.state === "stuck");
        workError(false);
        // A reply clears the cue immediately, even when new work must wait.
        if (list.updateNeedsYou(response.items)) draw();
        if (down()) {
          pending.current.work = items;
        } else {
          delete pending.current.work;
          list.working = items;
          draw();
        }
      } catch { if (!gone) workError(true); }
      finally { checking = false; }
    };
    load.current = async (more = false) => {
      // An observer may report the end just once while a head refresh is in flight.
      // Allow the two reads together, coalescing repeated taps and observer callbacks.
      const cursor = more ? list.before : null;
      if (gone || (more ? paging || !cursor : refreshing)) return;
      if (more) {
        paging = true;
        setBusy(true);
      } else refreshing = true;
      setFailed(old => old === (more ? "more" : "first") ? null : old);
      try {
        const page = await api.activityHistory(kind, cursor);
        // A new head with no overlap can move the cursor back to a gap.
        if (gone || (more && cursor !== list.before)) return;
        if (!more && down()) {
          pending.current.page = page;
          setFresh(list.hasNewActivity(page));
        } else {
          if (!more) { delete pending.current.page; setFresh(false); }
          list.merge(page, more);
          draw();
        }
      } catch {
        if (!gone && (!more || cursor === list.before)) setFailed(old => old === "more" ? old : more ? "more" : "first");
      } finally {
        if (more) {
          paging = false;
          if (!gone) setBusy(false);
        } else refreshing = false;
      }
    };
    const refresh = () => {
      if (document.hidden || gone) return;
      refreshWork.current();
      load.current();
    };
    refreshWork.current();
    load.current();
    const timer = setInterval(refresh, 15000);
    const off = [onReconnect(refresh), subscribe(e => { if (e.type === "sent-messages.updated") refresh(); })];
    document.addEventListener("visibilitychange", refresh);
    return () => {
      gone = true;
      clearInterval(timer);
      off.forEach(f => f());
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [kind, list]);
  useEffect(() => {
    if (!window.IntersectionObserver || !end.current || busy || failed === "more") return;
    let active = true;
    const observer = new IntersectionObserver(([e]) => {
      if (active && e.isIntersecting) load.current(true);
    }, { root: scroll.current, rootMargin: "400px" });
    observer.observe(end.current);
    return () => { active = false; observer.disconnect(); };
  }, [busy, failed, list.before]);

  const retry = <button className="btn" onClick={() => load.current(failed === "more")}>Try again</button>;
  return <main className="team-page activity" aria-label="Activity">
    <div className="activity-scroll" ref={scroll} onScroll={({ currentTarget: el }) => {
      if (!el.scrollTop && (pending.current.page || pending.current.work)) accept();
      // Rapid jumps can leave Show more visible without a new intersection notification.
      // Use the same guarded request as the observer and the button. Leave failures for Retry.
      if (el.scrollTop > 0 && list.before && !busy && failed !== "more" && el.scrollHeight - el.scrollTop - el.clientHeight <= 1) {
        load.current(true);
      }
    }}>
      <div className="activity-inner">
        {!list.loaded ? failed ? <div className="activity-state" role="alert"><b>Activity could not be loaded</b>The board did not answer. Nothing is lost.{retry}</div>
          : <><h2>Working now</h2><div role="status" aria-label="Loading activity" className="activity-box">
            {Array.from({ length: 7 }, (_, i) => <div key={i} className="activity-skeleton"><i /><i /></div>)}
          </div></> : <>
          <Working list={list} ticket={actions.onOpenTicket} retry={() => refreshWork.current()} failed={workFailed} />
          <div className="activity-filters" role="group" aria-label="Show">
            {(Object.keys(filters) as Filter[]).map(f => <button key={f} aria-pressed={f === kind} onClick={() => { if (f !== kind) choose(f); }}>{filters[f]}</button>)}
          </div>
          {kind === "sent" && <Rules list={list} />}
          {!!list.missing.length && <div className="activity-warning" role="alert">Could not load {list.missing.map(k => filters[k]).join(", ")}. <button className="btn" onClick={() => choose(kind)}>Try again</button></div>}
          {list.blocks.map((block, i, blocks) => <Rows needsYou={list.needsYou} key={block.id} block={block} version={block.version} list={list} actions={actions}
            today={new Date().toDateString()} prev={blocks[i - 1]?.lines.at(-1)?.date} next={blocks[i + 1]?.lines[0].date} />)}
          {failed && <div className="activity-state" role="alert">{failed === "more" ? "Older activity could not be loaded." : "Activity could not be refreshed."}{retry}</div>}
          {failed !== "more" && list.before ? <button className="activity-more" data-before={list.before} disabled={busy} ref={end} onClick={() => load.current(true)}>{busy ? "Loading older days…" : "Show more"}</button>
            : !failed && !list.blocks.length && !list.missing.length && <div className="activity-state">
              <b>{kind === "all" ? "No activity yet" : "Nothing here yet"}</b>{empty[kind]}
              {kind !== "all" && <button className="btn" onClick={() => choose("all")}>Show all activity</button>}
            </div>}
        </>}
      </div>
    </div>
    {fresh && <button className="btn primary activity-new" onClick={() => { scroll.current!.scrollTop = 0; accept(); }}>New activity</button>}
  </main>;
}
