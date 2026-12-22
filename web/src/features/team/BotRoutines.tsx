import { useState, useEffect, useContext, useRef } from "react";
import { Modal } from "../../components/Modal";
import { Select } from "../../components/Select";
import { useConnectionNames, BotNavigation, homePath, post, useAction, type Access, type Draft, type Home } from "./botHome";
import { Line } from "./TeammatePage";
import { TeammateAvatar } from "./Team";
const titles = { look: "Look around", memory: "Memory upkeep" };
const times: Record<string, string> = {
  "2h": "Every 2 hours, weekdays 08:00 to 20:00",
  "4h": "Every 4 hours, weekdays 08:00 to 20:00",
  morning: "Weekdays at 08:00",
  daily: "Daily at 03:00",
  weekly: "Mondays at 03:00",
};
type Job = keyof typeof titles;
type Source = { kind: string; id: string; available: boolean; error?: string };
type Run = {
  at: string;
  count?: number;
  error?: string;
  target?: number;
  details?: Source[];
  usage?: { model: string; cost_usd?: number; tokens?: number };
};
type Routine = { enabled: boolean; next?: string; cadence: string; running: boolean; last?: Run; history?: Run[] };
type Suggestion = {
  key: string;
  action: string;
  reason: string;
  board: string;
  source: string;
  reference: { label: string; url?: string; ticket?: string; commit?: string; connection?: string };
};
type View = Record<Job, Routine> & {
  revision: number;
  access: Access;
  hasChat: boolean;
  sources: { details: Source[] };
  modes?: Record<Job | "outside", string | null>;
  suggestions: Suggestion[];
};
const date = (s: string) => new Date(s).toLocaleString();
function sources(names: Map<string, string>, rows?: Source[]) {
  return rows?.map((s) => (
    <p key={s.kind + s.id}>
      {s.kind === "connection" ? "Connection · " : ""}
      {s.kind === "connection" ? names.get(s.id) ?? s.id : s.id} · {s.error || (s.available ? "Available" : "Unavailable")}
    </p>
  ));
}
function status(r: Routine, hasChat: boolean) {
  return [
    times[r.cadence],
    r.running
      ? "Running"
      : !r.enabled
      ? "Paused"
      : !hasChat
      ? "After your first home chat"
      : r.next
      ? "Next " + date(r.next)
      : "Waiting",
    r.last ? "Last " + date(r.last.at) : "No runs here yet",
    r.last?.error,
  ]
    .filter(Boolean)
    .join(" · ");
}
// Only mounted views of this board and bot share updates. Never cache another board’s history.
export function BotRoutines({ slug, id, refresh, boardName }: { slug: string; id: string; refresh?: () => void;
  /** Names the board the suggestions are from (the Schedules page, which can show others). */
  boardName?: string }) {
  const nav = useContext(BotNavigation);
  const [job, setJob] = useState<Job>();
  const [view, setView] = useState<View>();
  const names = useConnectionNames(!!view?.sources.details.some((s) => s.kind === "connection"));
  const path = homePath(slug, id) + "/routines";
  const { busy, error, run } = useAction();
  const [readError, setReadError] = useState("");
  const version = useRef(0);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    function receive(e: Event) {
      const v = (e as CustomEvent<View>).detail;
      version.current++;
      clearTimeout(timer);
      setView((prev) => {
        if (prev && prev.revision > v.revision) return prev;
        const sameAgent = JSON.stringify(prev?.access?.agent) === JSON.stringify(v.access?.agent);
        return v.modes || !sameAgent ? v : { ...v, modes: prev?.modes };
      });
      setReadError("");
      timer = setTimeout(read, v.look.running || v.memory.running ? 1500 : 60000);
    }
    function read() {
      const start = ++version.current;
      post<View>(path).then(
        (v) => {
          if (start === version.current) receive(new CustomEvent(path, { detail: v }));
        },
        (e) => {
          if (start === version.current) setReadError(String(e));
        },
      );
    }
    window.addEventListener(path, receive);
    window.addEventListener("focus", read);
    read();
    return () => {
      version.current++;
      clearTimeout(timer);
      window.removeEventListener(path, receive);
      window.removeEventListener("focus", read);
    };
  }, [path]);
  function change(body: unknown) {
    void run(async () => {
      const v = await post<View>(path, body);
      window.dispatchEvent(new CustomEvent(path, { detail: v }));
    });
  }
  const errors = (error || readError) && (
    <p role="alert">
      {error || readError}{" "}
      <button className="btn" onClick={() => change({})}>
        Refresh
      </button>
    </p>
  );
  if (!view) return errors || <small>Loading routines…</small>;
  const v = view;
  function set(job: Job, settings: Partial<Routine>) {
    change({ action: "set", revision: v.revision, job, settings });
  }
  const running = v.look.running || v.memory.running;
  const ideas = v.suggestions.filter((s) => s.board === slug);
  return (
    <div className="bot-stack">
      {refresh && (
        <div className="bot-actions">
          <h3>Routines</h3>
          {nav && (
            <button className="btn ghost" onClick={() => nav.schedules(id)}>
              Schedules
            </button>
          )}
        </div>
      )}
      <div className="bot-card">
        {(["look", "memory"] as const).map((k) => (
          <div className="tp-ln" key={k}>
            <Line
              title={titles[k]}
              sub={status(v[k], v.hasChat)}
              warn={!!v[k].last?.error}
              onClick={() => {
                setJob(k);
                change({ action: "check" });
              }}
            />
            <button
              className="btn"
              role="switch"
              aria-label={titles[k]}
              aria-checked={v[k].enabled}
              disabled={busy}
              onClick={() => set(k, { enabled: !v[k].enabled })}
            >
              {v[k].enabled ? "On" : "Off"}
            </button>
          </div>
        ))}
      </div>
      <small className="muted">Uses your AI plan. Runs once per teammate across boards.</small>
      {!job && errors}
      {ideas.length ? <h3>Suggestions{boardName && ` · ${boardName}`}</h3> : <small>No suggestions waiting{boardName && ` on ${boardName}`}.</small>}
      {ideas.map(({ key, action, reason, reference: r, source }) => (
        <section className="bot-card bot-stack" key={key}>
          <b>{action}</b>
          <p>{reason}</p>
          <small>
            {slug} · {source.split("/")[0]} ·{" "}
            {r.url?.startsWith("https://") ? (
              <a href={r.url} target="_blank" rel="noreferrer">
                {r.label}
              </a>
            ) : (
              r.label
            )}{" "}
            {r.ticket || (!r.url && r.commit) || r.connection}
          </small>
          <div className="bot-actions">
            <button
              className="btn primary"
              disabled={busy || !nav}
              onClick={() =>
                void run(async () => {
                  const d = await post<Draft>(path, { action: "draft", key });
                  if (d.profile !== slug || d.teammate !== id) throw Error("Suggestion changed");
                  nav?.draft(d);
                })
              }
            >
              Open in New ticket
            </button>
            <button className="btn" disabled={busy} onClick={() => change({ action: "dismiss", key })}>
              Dismiss
            </button>
          </div>
        </section>
      ))}
      {job && (
        <Modal title={titles[job]} onClose={() => setJob(undefined)}>
          <div className="bot-stack">
            <p>
              {job === "look"
                ? "Suggest work from this board and permitted connections. You decide whether to create a ticket."
                : "Tidy new home chats when this teammate is idle across boards. Other teammates can keep working."}
            </p>
            <b>Schedule · local time</b>
            <Select
              ariaLabel="Schedule"
              value={v[job].cadence}
              options={(job === "look" ? ["2h", "4h", "morning"] : ["daily", "weekly"]).map((value) => ({
                value,
                label: times[value],
              }))}
              onChange={(cadence) => set(job, { cadence })}
            />
            <p>{status(v[job], v.hasChat)}</p>
            {errors}
            <b>Sources · {slug}</b>
            {job === "look" ? (
              <>
                {sources(names, v.sources.details)}
                {nav && (
                  <button className="btn" onClick={() => { setJob(undefined); nav.connections(); }}>
                    Manage connections
                  </button>
                )}
              </>
            ) : (
              <p>Home chat on this board</p>
            )}
            {[
              v.access.unavailable,
              v.modes?.[job] || v.access.localRoutineReason,
              job === "look" && (v.modes?.outside || v.access.outsideRoutineReason),
            ].map((m, i) => m && <p key={i}>{m}</p>)}
            <button
              className="btn primary"
              disabled={busy || !!running || !v[job].enabled || !v.hasChat}
              onClick={() => change({ action: "run", job })}
            >
              Run now
            </button>
            <h3>Recent activity</h3>
            {v[job].history?.map((r) => (
              <div className="bot-card" key={r.at}>
                <b>{date(r.at)}</b>
                <p>{r.error ?? (r.count ?? 0) + (job === "look" ? " suggestions" : " facts")}</p>
                {sources(names, r.details)}
                {r.usage && (
                  <small>
                    {r.usage.model} {r.usage.tokens != null && r.usage.tokens + " tokens"}{" "}
                    {r.usage.cost_usd != null && "$" + r.usage.cost_usd}
                  </small>
                )}
                {job === "memory" && !!r.target && (
                  <button
                    className="btn"
                    disabled={busy}
                    onClick={() =>
                      void run(async () => {
                        const base = homePath(slug, id);
                        const { snapshot } = await post<Home>(base);
                        await post(base + "/undo", {
                          page: "boardMemory",
                          revision: snapshot.boardMemory.revision,
                          target: r.target,
                        });
                        setJob(undefined);
                        refresh?.();
                      })
                    }
                  >
                    Undo upkeep
                  </button>
                )}
              </div>
            ))}
          </div>
        </Modal>
      )}
    </div>
  );
}
export interface RoutineMate { value: string; label: string; name: string; handle: string }

/** The Schedules page's Routines: pick a teammate, then its two routines and the board's suggestions. */
export function ScheduleRoutines({ slug, boardName, bots, initial }: {
  slug: string; boardName: string; bots: RoutineMate[]; initial?: string;
}) {
  const [selected, select] = useState(initial);
  useEffect(() => { if (initial) select(initial); }, [initial]);
  const mate = bots.find((b) => b.value === selected) ?? bots[0];
  if (!mate) return null;
  const face = (m: RoutineMate) => <TeammateAvatar name={m.name} size={26} />;
  return (
    <section className="bot-stack routine-mates">
      <h2>Routines</h2>
      <div className="field">
        <span className="field-label">Teammate</span>
        <Select className="routine-mate" ariaLabel="Teammate" value={mate.value} onChange={select} menuClassName="routine-menu"
          options={bots.map(({ value, label }) => ({ value, label }))}
          renderOption={(o) => {
            const m = bots.find((b) => b.value === o.value)!;
            return <>{face(m)}<span className="select-label">{m.label}<small className="muted">@{m.handle}</small></span></>;
          }}
          renderValue={() => <span className="routine-board">{face(mate)}<span>{mate.label}</span></span>} />
      </div>
      <BotRoutines key={slug + "/" + mate.value} slug={slug} id={mate.value} boardName={boardName} />
    </section>
  );
}
