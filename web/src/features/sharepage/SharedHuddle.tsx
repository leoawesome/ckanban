// The ticket's huddles to read: who is in, what they say, what they found, and a teammate's steps. The board's own rows,
// without anything that writes to the huddle or steers it.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Huddle } from "../../lib/api";
import { CheckIcon } from "../../components/icons";
import { Select } from "../../components/Select";
import { timeAgo } from "../../lib/time";
import { HelperFace } from "../helper/HelperFace";
import { participantMood } from "../avatar/avatarMood";
import { participantActivity, type HuddleState } from "../huddle/huddle";
import { HandInCard, MentionText, Message } from "../huddle/HuddlePanel";
import { SessionPanel } from "../huddle/HuddleSession";

const STATE: Record<Huddle["status"], string> = { live: "Live", stopped: "Stopped", closed: "Closed" };
const none = () => {};

export function SharedHuddle({ slug, state, picked, onPick, onChat }: { slug: string; state: HuddleState; picked: string | null; onPick: (id: string) => void; onChat: () => void }) {
  const h = state.huddle;
  const log = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const [viewing, setViewing] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  useEffect(() => setViewing(null), [h?.id]);
  useLayoutEffect(() => { const el = log.current; if (el && stick.current) el.scrollTop = el.scrollHeight; }, [state.messages.length, h?.id]);
  if (!h) return <div className="shp-scroll muted">{state.error ? `Couldn't load the huddle: ${state.error}` : <><span className="spinner" /> Loading the huddle…</>}</div>;
  const handles = ["you", "main", "all", ...h.participants.map((p) => p.handle)];
  const by = new Map(h.participants.map((p) => [p.handle, p]));
  const people = h.participants.filter((p) => p.kind !== "human");
  const seen = people.find((p) => p.handle === viewing);
  const step = (d: 1 | -1) => setViewing(people[(people.findIndex((p) => p.handle === viewing) + d + people.length) % people.length].handle);
  return (
    <div className="huddle shp-huddle">
      <header className="shp-huddle-head">
        <span className={`badge ${h.status === "live" ? "running" : "stopped"}`}>{STATE[h.status]}</span>
        <b>{h.topic || "Huddle"}</b>
        {state.list.length > 1 && (
          <Select value={picked ?? h.id} ariaLabel="Which huddle" onChange={onPick}
            options={state.list.map((x) => ({ value: x.id, label: `${x.topic || "Huddle"} · ${timeAgo(x.createdAt)}` }))} />
        )}
      </header>
      <div className="shp-seats" role="group" aria-label="Who is in">
        {people.map((p) => (
          <button key={p.handle} type="button" className="shp-seat" aria-pressed={viewing === p.handle} onClick={() => setViewing(viewing === p.handle ? null : p.handle)} title={`See what @${p.handle} did`}>
            <HelperFace p={p} size={24} mood={participantMood(p, h.status === "closed")} />
            <span><b>@{p.handle}</b><small>{participantActivity(p) || p.role}</small></span>
          </button>
        ))}
      </div>
      <div className="huddle-body shp-huddle-body">
        {seen ? <SessionPanel slug={slug} huddle={h} participant={seen} onClose={() => setViewing(null)} onStep={step} onOpenChat={onChat} /> : (
          <div className="huddle-log" ref={log} tabIndex={0} aria-label="Huddle"
            onScroll={(e) => { const el = e.currentTarget; stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40; }}>
            {state.hasMore && <button type="button" className="btn ghost small load-earlier" disabled={loading} onClick={() => { setLoading(true); void state.loadEarlier().finally(() => setLoading(false)); }}>{loading ? "Loading…" : "Load earlier"}</button>}
            {h.findings.length > 0 && (
              <section className="shp-box shp-finds" aria-label="Finds">
                <b>Finds</b>
                <ul>{h.findings.map((f) => <li key={f.id} className={f.status === "resolved" ? "done" : undefined}>
                  {f.status === "resolved" ? <CheckIcon size={14} aria-label="Fixed" /> : <span className="shp-open-dot" role="img" aria-label="Open" />}<span><MentionText text={f.text} handles={handles} /></span></li>)}</ul>
              </section>
            )}
            {state.messages.map((m) => (m.kind === "handin"
              ? <HandInCard key={m.seq} slug={slug} huddle={h} m={m} p={by.get(m.from)} handles={handles} onError={none} />
              : <Message key={m.seq} m={m} p={by.get(m.from)} handles={handles} forYou={false} byHandle={by} closed={h.status === "closed"} />))}
          </div>
        )}
      </div>
    </div>
  );
}
