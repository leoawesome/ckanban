import { useState, useEffect, useContext, useRef, type ReactNode } from "react";
import { afterBackSteps } from "../../app/backEntry";
import { Select } from "../../components/Select";
import { api } from "../../lib/api";
import { useConnectionNames, BotNavigation, homePath, post, useAction, type Access, type Draft } from "./botHome";
import { createPortal } from "react-dom";
import { ClockIcon, EyeIcon } from "../../components/icons";
import { Line, Section } from "./TeammatePage";
import { TeammateAvatar } from "./Team";
import { LookWindow } from "./LookWindow";
import { lookLine, type Look, type LookRow, type LookSettings } from "./lookText";
const TITLE = "Look around";
type Source = { kind: string; id: string; available: boolean; error?: string };
type Suggestion = {
  key: string;
  action: string;
  reason: string;
  board: string;
  source: string;
  reference: { label: string; url?: string; ticket?: string; commit?: string; connection?: string };
};
type View = {
  look: Look;
  revision: number;
  access: Access;
  /** Its last rounds, on every board. */
  recent?: LookRow[];
  more?: boolean;
  home?: { slug: string; name: string } | null;
  /** Other boards with suggestions waiting. */
  ideaBoards?: string[];
  sources: { details: Source[] };
  modes?: Record<"look" | "outside", string | null>;
  suggestions: Suggestion[];
};
/** A teammate's routines as board `slug` shows them, read again each minute (sooner while a round runs). Mounted views of
 *  one board and teammate share updates; another board's suggestions are never mixed in. */
function useRoutines(slug: string, id: string, stamp?: string) {
  const [view, setView] = useState<View>();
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
  }, [path, stamp]);
  async function change(body: unknown) {
    let ok = false;
    await run(async () => {
      const v = await post<View>(path, body);
      window.dispatchEvent(new CustomEvent(path, { detail: v }));
      ok = true;
    });
    return ok;
  }
  const errors: ReactNode = (error || readError) && (
    <p role="alert">
      {error || readError}{" "}
      <button className="btn" onClick={() => void change({})}>
        Refresh
      </button>
    </p>
  );
  return { view, path, busy, run, change, errors };
}

/** One board's waiting suggestions of a teammate, each with Open in New ticket and Dismiss. */
function Ideas({ slug, id, rows, routines: { path, busy, run, change } }: {
  slug: string; id: string; rows: Suggestion[]; routines: Omit<ReturnType<typeof useRoutines>, "view">;
}) {
  const nav = useContext(BotNavigation);
  return rows.filter((s) => s.board === slug).map(({ key, action, reason, reference: r, source }) => (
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
        <button className="btn" disabled={busy} onClick={() => void change({ action: "dismiss", key })}>
          Dismiss
        </button>
      </div>
    </section>
  ));
}

/** The suggestions waiting on another board the teammate looks at. */
function OtherBoard({ slug, id, name, alerts }: { alerts?: HTMLElement | null; slug: string; id: string; name: string }) {
  const { view, ...routines } = useRoutines(slug, id);
  const error = alerts && routines.errors ? createPortal(routines.errors, alerts) : routines.errors;
  if (!view || !view.suggestions.length) return error || null;
  return view.suggestions.length > 0 && (
    <>
      <h3>Suggestions · {name}</h3>
      {error}
      <Ideas slug={slug} id={id} rows={view.suggestions} routines={routines} />
    </>
  );
}

export function BotRoutines({ slug, id, handle, own, stamp, boardName, children, alerts }: { children?: ReactNode; alerts?: HTMLElement | null; slug: string; id: string; handle: string;
  /** On the teammate's own page: a title with a way to the Schedules page. */
  own?: boolean;
  /** Changes when the page was read again: so is this. */
  stamp?: string;
  /** Names the board the suggestions are from (the Schedules page, which can show others). */
  boardName?: string }) {
  const nav = useContext(BotNavigation);
  const [open, setOpen] = useState(false);
  const { view: v, ...routines } = useRoutines(slug, id, stamp);
  const { path, busy, change, errors } = routines;
  const names = useConnectionNames(!!v?.sources.details.some((s) => s.kind === "connection"));
  const others = v?.ideaBoards ?? [];
  const [boards, setBoards] = useState(new Map<string, string>());
  useEffect(() => {
    if (!others.length) return;
    let live = true;
    api.profiles().then((all) => { if (live) setBoards(new Map(all.map((b) => [b.slug, b.name]))); }, () => {});
    return () => { live = false; };
  }, [others.join()]);
  const alert = alerts && errors ? createPortal(errors, alerts) : errors;
  const group = (row: ReactNode) => (
    <Section title="What it does by itself">
      {row}
      {nav && <Line lead={<ClockIcon size={16} />} title="Schedules" onClick={() => nav.schedules(id)} />}
      {children}
    </Section>
  );
  if (!v) {
    const loading = alert || <small>Loading routines…</small>;
    return own ? group(loading) : loading;
  }
  const look = v.look;
  const set = (settings: Partial<LookSettings> & { enabled?: boolean }) => change({ action: "set", revision: v.revision, job: "look", settings });
  const ideas = v.suggestions.filter((s) => s.board === slug);
  const row = (
    <div className={own ? "tp-look" : "tp-ln"}>
      <Line lead={own ? <EyeIcon size={16} /> : undefined} title={TITLE}
        sub={own && !look.enabled ? null : lookLine(look)}
        warn={!!look.enabled && !!look.problem}
        onClick={() => { setOpen(true); void change({ action: "check" }); }} />
      <button className="btn" role="switch" aria-label={TITLE} aria-checked={!!look.enabled} disabled={busy}
        onClick={() => void set({ enabled: !look.enabled })}>
        {look.enabled ? "On" : "Off"}
      </button>
    </div>
  );
  return (
    <div className="bot-stack">
      {own ? group(row) : <div className="bot-card">{row}</div>}
      <small className="muted">Uses your AI plan. One setting for all boards.</small>
      {!open && alert}
      {ideas.length ? <h3>Suggestions{boardName && ` · ${boardName}`}</h3>
        : !others.length && look.enabled && look.mode !== "act" && <small>No suggestions waiting{boardName && ` on ${boardName}`}.</small>}
      <Ideas slug={slug} id={id} rows={ideas} routines={routines} />
      {others.map((b) => <OtherBoard alerts={alerts} key={b} slug={b} id={id} name={boards.get(b) ?? b} />)}
      {open && (
        <LookWindow path={path} handle={handle} look={look} home={v.home ?? null} recent={v.recent ?? []} more={!!v.more} busy={busy} error={errors}
          save={set} runNow={() => void change({ action: "run", job: "look" })} onClose={() => setOpen(false)}
          open={nav?.ticket && ((r) => { setOpen(false); afterBackSteps(() => nav.ticket!(r.ticket!, r.board!)); })}>
          <details className="look-reads">
            <summary>What it reads</summary>
            {v.sources.details.map((s) => (
              <p key={s.kind + s.id}>
                {s.kind === "connection" ? `Connection · ${names.get(s.id) ?? s.id}` : s.id} · {s.error || (s.available ? "Available" : "Unavailable")}
              </p>
            ))}
            {[v.access?.unavailable, v.modes?.look || v.access?.localRoutineReason, v.modes?.outside || v.access?.outsideRoutineReason].map((m, i) => m && <p key={i}>{m}</p>)}
            {nav && (
              <button type="button" className="btn" onClick={() => { setOpen(false); afterBackSteps(nav.connections); }}>
                Manage connections
              </button>
            )}
          </details>
        </LookWindow>
      )}
    </div>
  );
}
export interface RoutineMate { value: string; label: string; name: string; handle: string }

/** The Schedules page's Routines: pick a teammate, then its Look around and its suggestions. */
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
      <BotRoutines key={slug + "/" + mate.value} slug={slug} id={mate.value} handle={mate.handle} boardName={boardName} />
    </section>
  );
}
