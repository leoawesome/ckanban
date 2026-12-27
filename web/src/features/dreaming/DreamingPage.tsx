// The Dreaming page: every night an AI reads what happened on the boards and improves what the AIs know. One day at a time,
// with arrows, a filter per board and the settings behind the gear. The server's side is contracts/api.md, "Dreaming".
import { useCallback, useEffect, useRef, useState } from "react";
import { api, onReconnect, subscribe, type DreamChange, type DreamDay, type DreamingState } from "../../lib/api";
import { EmptyState, FormError, LoadState } from "../../components/formParts";
import { ChevronLeftIcon, ChevronRightIcon, GearIcon, MoonIcon } from "../../components/icons";
import { useEdgeFade } from "../../hooks/useEdgeFade";
import { useBoardRead } from "../team/MemoryPage";
import { boardKey, DreamBoards } from "./DreamDayView";
import { DreamSettings } from "./DreamSettings";
import { dayLine, dayNote, dayText, STEP, WAITING, whenText } from "./dreamText";

const readState = () => api.dreaming();

/**
 * The day `want` (null: the newest, whose date then goes to `onDay`, so a night that starts meanwhile doesn't take the day
 * being read away). `day` null with `none`: there is no day at all. A refresh keeps the last answer until the next one.
 */
function useDay(want: string | null, onDay: (day: string | null) => void) {
  const [got, setGot] = useState<{ day: DreamDay | null; none: boolean; error: string | null }>({ day: null, none: false, error: null });
  const latest = useRef(0);
  const shown = useRef<string | null>(null);
  const load = useCallback(async (retry = false) => {
    const request = ++latest.current;
    if (retry) setGot((g) => ({ ...g, error: null }));
    try {
      const day = await api.dreamDay(want ?? "latest");
      if (request !== latest.current) return;
      shown.current = day.date;
      setGot({ day, none: false, error: null });
      if (want === null) onDay(day.date);
    } catch (e) {
      if (request !== latest.current) return;
      const gone = (e as { status?: number }).status === 404;
      if (gone && want !== null) return onDay(null);
      if (gone) shown.current = null;
      setGot((g) => (gone ? { day: null, none: true, error: null } : { ...g, error: (e as Error).message || "The day can’t be read." }));
    }
  }, [want, onDay]);
  useEffect(() => {
    if (want === null || shown.current !== want) void load(true);
    return () => { latest.current++; };
  }, [want, load]);
  /** A change just undone or redone, before the refresh that follows it; a read already on its way is older. */
  const put = (c: DreamChange) => {
    latest.current++;
    setGot((g) => ({ ...g, day: g.day && { ...g.day, boards: g.day.boards.map((b) => ({ ...b, changes: b.changes.map((o) => (o.id === c.id ? c : o)) })) } }));
  };
  return { ...got, load, put };
}

export function DreamingPage({ board, day: want, onDay, onOpenTicket }: {
  /** The board that is open: the first use offers to switch it on. */
  board: { slug: string; name: string };
  day: string | null;
  onDay: (day: string | null) => void;
  onOpenTicket: (board: string, ticket: string) => void;
}) {
  const state = useBoardRead<DreamingState>("", readState);
  const { day, none, error, load, put } = useDay(want, onDay);
  const loadState = state.load;
  useEffect(() => {
    const again = () => { void loadState(); void load(); };
    const off = [subscribe((e) => {
      if (e.type === "dreaming.updated") e.date === null ? void loadState() : again();
    }), onReconnect(again)];
    return () => off.forEach((f) => f());
  }, [load, loadState]);
  const [settings, setSettings] = useState(false);
  const [filter, setFilter] = useState<{ date: string; board: string } | null>(null);
  const chips = useEdgeFade<HTMLDivElement>();

  const v = state.value;
  const on = v?.settings.boards.some((b) => b.on || b.suggest);
  const sheet = settings && <DreamSettings state={v} loadError={state.error} onRetry={() => void state.load(true)} onSaved={state.put} onClose={() => setSettings(false)} />;
  const gear = <button type="button" className="btn drm-ic" aria-label="Dreaming settings" title="Dreaming settings" onClick={() => setSettings(true)}><GearIcon size={20} /></button>;

  if (none) {
    return (
      <Frame>
        {!v ? <LoadState error={state.error} rows={4} onRetry={() => void state.load(true)} />
          : v.running ? <><div className="drm-head"><h1 className="tp-grow">The first night is running</h1>{gear}</div><p className="tp-box drm-note" role="status">{STEP[v.running.step]}. What it changes shows here.</p></>
          : on ? <EmptyState icon={<MoonIcon size={20} />} title="No night has run yet" actions={<button type="button" className="btn" onClick={() => setSettings(true)}>Boards and time</button>}>
              {v.waiting ? WAITING[v.waiting] : v.nextAt ? `The first one starts ${whenText(v.nextAt)}.` : "The first one starts tonight."} In the morning this page shows what it saw, changed and turned down.
            </EmptyState>
          : <FirstUse board={v.settings.boards.find((b) => b.slug === board.slug)} onSaved={state.put} onChoose={() => setSettings(true)} />}
        {sheet}
      </Frame>
    );
  }

  const date = want ?? day?.date ?? null;
  const here = day?.date === date ? day : null;
  // While a day loads or can't be read, the arrows still lead back to the last one that could.
  const older = here ? here.older : day && date && day.date < date ? day.date : null;
  const newer = here ? here.newer : day && date && day.date > date ? day.date : null;
  const arrow = (label: string, to: string | null, icon: typeof ChevronLeftIcon) => {
    const Icon = icon;
    // Not `disabled`: at the last day that would take the keyboard's place away.
    return <button type="button" className="btn drm-ic" aria-label={label} aria-disabled={!to || undefined} onClick={() => to && onDay(to)}><Icon size={20} /></button>;
  };
  const only = here && filter?.date === here.date && here.boards.some((b) => boardKey(b) === filter.board) ? filter.board : null;
  const note = here && dayNote(here, v?.running ?? null);
  return (
    <Frame>
      <div className="drm-head">
        {arrow("Day before", older, ChevronLeftIcon)}
        <h1 className="tp-grow" aria-live="polite">{date ? dayText(date) : <span className="sr-only">Dreaming</span>}</h1>
        {arrow("Day after", newer, ChevronRightIcon)}
        {gear}
      </div>
      {v && !on && <p className="drm-why drm-mid">Dreaming is off on every board, so no new night comes. <button type="button" className="link-btn" onClick={() => setSettings(true)}>Choose boards</button></p>}
      {v?.waiting && <p className="drm-why drm-mid" role="status">{WAITING[v.waiting]}</p>}
      {!here ? <LoadState error={error} rows={4} onRetry={() => void load(true)} /> : <div key={here.date} className="drm-day">
        <p className={`drm-why drm-mid${here.state === "failed" ? " bad" : ""}`}>{dayLine(here)}</p>
        {here.boards.length > 1 && (
          <div className="drm-chips" role="group" aria-label="Show" {...chips}>
            {[null, ...here.boards].map((b) => {
              const key = b && boardKey(b);
              return <button key={key ?? "every"} type="button" className={`chip${only === key ? " on" : ""}`} aria-pressed={only === key}
                onClick={() => setFilter(key === null ? null : { date: here.date, board: key })}>{b ? b.name : "Everything"}</button>;
            })}
          </div>
        )}
        {note && <p className={`tp-box drm-note${here.state === "failed" ? " bad" : ""}`} role={here.state === "running" ? "status" : undefined}>{note}</p>}
        <DreamBoards day={here} only={only} onChanged={put} onOpenTicket={onOpenTicket} />
      </div>}
      {sheet}
    </Frame>
  );
}

function Frame({ children }: { children: React.ReactNode }) {
  return <div className="tp-single drm"><div className="tp-wide">{children}</div></div>;
}

/** Nobody switched a board on yet: what Dreaming does, and the switch for the board that is open. */
function FirstUse({ board, onSaved, onChoose }: { board?: { slug: string; name: string }; onSaved: (s: DreamingState) => void; onChoose: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const turnOn = async () => {
    if (busy || !board) return;
    setBusy(true);
    setError(null);
    try {
      onSaved(await api.setDreaming({ boards: { [board.slug]: true } }));
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };
  return (
    <EmptyState icon={<MoonIcon size={20} />} title="Your AIs can learn while you sleep" actions={<>
      {board && <button type="button" className="btn primary" aria-disabled={busy || undefined} onClick={() => void turnOn()}>Turn on for {board.name}</button>}
      <button type="button" className={board ? "btn" : "btn primary"} onClick={onChoose}>Choose boards and time</button>
      <FormError>{error}</FormError>
    </>}>
      Every night an AI reads what happened on the boards you choose and improves what your AIs know. Two reviewers check each change first. In the morning this page shows every change, and you can undo each one. It uses some of your AI plan, and every board is off until you switch it on.
    </EmptyState>
  );
}
