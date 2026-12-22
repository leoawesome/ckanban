import { useState, useEffect, useContext, useRef } from "react";
import { Modal } from "../../components/Modal";
import { Select } from "../../components/Select";
import { useConnectionNames, BotNavigation, homePath, post, useAction, type Access, type Draft } from "./botHome";
import { Line } from "./TeammatePage";
import { TeammateAvatar } from "./Team";
const TITLE = "Look around";
const times: Record<string, string> = {
  "2h": "Every 2 hours, weekdays 08:00 to 20:00",
  "4h": "Every 4 hours, weekdays 08:00 to 20:00",
  morning: "Weekdays at 08:00",
};
type Source = { kind: string; id: string; available: boolean; error?: string };
type Run = {
  at: string;
  count?: number;
  error?: string;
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
type View = {
  look: Routine;
  revision: number;
  access: Access;
  hasChat: boolean;
  sources: { details: Source[] };
  modes?: Record<"look" | "outside", string | null>;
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
  const [open, setOpen] = useState(false);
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
      timer = setTimeout(read, v.look.running ? 1500 : 60000);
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
  const look = v.look;
  function set(settings: Partial<Routine>) {
    change({ action: "set", revision: v.revision, job: "look", settings });
  }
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
        <div className="tp-ln">
          <Line
            title={TITLE}
            sub={status(look, v.hasChat)}
            warn={!!look.last?.error}
            onClick={() => {
              setOpen(true);
              change({ action: "check" });
            }}
          />
          <button
            className="btn"
            role="switch"
            aria-label={TITLE}
            aria-checked={look.enabled}
            disabled={busy}
            onClick={() => set({ enabled: !look.enabled })}
          >
            {look.enabled ? "On" : "Off"}
          </button>
        </div>
      </div>
      <small className="muted">Uses your AI plan. Runs once per teammate across boards.</small>
      {!open && errors}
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
      {open && (
        <Modal title={TITLE} onClose={() => setOpen(false)}>
          <div className="bot-stack">
            <p>Suggest work from this board and permitted connections. You decide whether to create a ticket.</p>
            <b>Schedule · local time</b>
            <Select
              ariaLabel="Schedule"
              value={look.cadence}
              options={Object.entries(times).map(([value, label]) => ({ value, label }))}
              onChange={(cadence) => set({ cadence })}
            />
            <p>{status(look, v.hasChat)}</p>
            {errors}
            <b>Sources · {slug}</b>
            {sources(names, v.sources.details)}
            {nav && (
              <button className="btn" onClick={() => { setOpen(false); nav.connections(); }}>
                Manage connections
              </button>
            )}
            {[
              v.access.unavailable,
              v.modes?.look || v.access.localRoutineReason,
              v.modes?.outside || v.access.outsideRoutineReason,
            ].map((m, i) => m && <p key={i}>{m}</p>)}
            <button
              className="btn primary"
              disabled={busy || !!look.running || !look.enabled || !v.hasChat}
              onClick={() => change({ action: "run", job: "look" })}
            >
              Run now
            </button>
            <h3>Recent activity</h3>
            {look.history?.map((r) => (
              <div className="bot-card" key={r.at}>
                <b>{date(r.at)}</b>
                <p>{r.error ?? (r.count ?? 0) + " suggestions"}</p>
                {sources(names, r.details)}
                {r.usage && (
                  <small>
                    {r.usage.model}{" "}
                    {r.usage.cost_usd != null && "$" + r.usage.cost_usd}
                  </small>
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

/** The Schedules page's Routines: pick a teammate, then its routine and the board's suggestions. */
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
