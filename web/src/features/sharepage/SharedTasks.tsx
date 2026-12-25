import { useEffect, useState } from "react";
import { api, subscribe, type FeatureStatus } from "../../lib/api";
import { ChevronRightIcon } from "../../components/icons";
import { useLoadAgain } from "../../hooks/useLoadAgain";
import { TicketText } from "../../components/TicketText";
import { TeammateAvatar } from "../team/Team";
import type { SharedTicket } from "./api";
import { kindName, taskState } from "./pageText";

/** The feature's saved status in the owner's own order: what is done and what comes next. */
function useStatus(slug: string, id: string) {
  const [status, setStatus] = useState<FeatureStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = () => api.featureStatus(slug, id).then((s) => { setStatus(s); setError(null); }, (e: Error) => setError(e.message));
  useLoadAgain(error, load);
  useEffect(() => {
    void load();
    let t: ReturnType<typeof setTimeout> | null = null;
    // Its tasks change often while they work: read it again at most every few seconds.
    const off = subscribe((e) => {
      if (e.type !== "ticket.updated" || e.profile !== slug || t) return;
      t = setTimeout(() => { t = null; void load(); }, 3000);
    });
    return () => { off(); if (t) clearTimeout(t); };
  }, [slug, id]);
  return status;
}

export function SharedTasks({ slug, id, tasks, owner, mate, onOpen }: {
  slug: string; id: string; tasks: SharedTicket[]; owner: string; mate: (t: SharedTicket) => string | null; onOpen: (id: string) => void;
}) {
  const status = useStatus(slug, id);
  // A group or a round only holds tasks: the count and the rows are the work itself.
  const work = tasks.filter((t) => t.kind !== "group" && t.kind !== "round");
  const done = work.filter((t) => t.status === "done").length;
  const next = status?.saved?.next?.trim();
  const subs = status?.facts.subFeatures ?? [];
  return (
    <div className="shp-scroll shp-tasks">
      <section className="shp-box" aria-label="Status">
        <b>{done} of {work.length} done</b>
        <progress className="shp-progress" value={done} max={work.length || 1} aria-label={`${done} of ${work.length} tasks done`} />
        {next && <p><span className="muted">Next: </span><TicketText text={next} /></p>}
      </section>
      {status?.saved?.waiting?.trim() && <section className="shp-box"><p><span className="muted">Waits for {owner}: </span><TicketText text={status.saved.waiting} /></p></section>}
      <ul className="shp-rows">
        {work.map((t) => {
          const s = taskState(t);
          const who = mate(t);
          return (
            <li key={t.id}>
              <button type="button" className="shp-row" onClick={() => onOpen(t.id)} data-task={t.id}>
                {who ? <TeammateAvatar name={who} size={24} /> : <span className="shp-no-face" aria-hidden />}
                <span className="shp-row-name"><b>{t.title}</b><small>{kindName(t.kind, owner)}</small></span>
                <span className={`badge ${s.tone}`}>{s.text}</span>
                <ChevronRightIcon size={14} aria-hidden />
              </button>
            </li>
          );
        })}
        {subs.map((f) => <li key={f.id} className="shp-sub"><span className="muted">Another feature inside this one: </span>{f.title} · {f.state}</li>)}
      </ul>
    </div>
  );
}
