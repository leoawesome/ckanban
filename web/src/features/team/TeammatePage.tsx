// The Team page owns the sheets. Shared teammates supply their extra rows through BotProfile.
import { useEffect, useId, useState, type ReactNode } from "react";
import { api, type TeamAi, type Teammate, type TeammateJob, type TeammatePlace, type TeamUsage } from "../../lib/api";
import { BellIcon, ChevronRightIcon, ClockIcon, PenIcon, HuddleIcon, KeyIcon, MemoryIcon, BoltIcon, StarIcon, TrashIcon, RestoreIcon } from "../../components/icons";
import { useMedia } from "../../hooks/usePhone";
import { useNow } from "../../hooks/useNow";
import { fullTime, timeAgo } from "../../lib/time";
import { clockTime } from "../usage/limitText";
import { EditAppearance } from "./EditAppearance";
import { useSavedAvatars } from "../avatar/AvatarFace";
import { DeskFace } from "../desk/DeskFace";
import { deskMate } from "../desk/desk";
import { SOFTWARE } from "../joining/joinText";
import { BotProfile } from "./BotProfile";
import { jobNote, nowhereText, placeNeed, placeNeeds, placeNote, placesNote, placeState, runsOnText, stepText } from "./teamPageText";

const clock = (iso: string) => clockTime(iso);
/** The page asks again where the teammate is this often while it is open (a cheap read from memory on the server). */
const NOW_EVERY_MS = 20_000;

export interface PageActions {
  onEdit: () => void;
  onRunsOn: () => void;
  onJob: (job: TeammateJob) => void;
  /** Opens the Memory page, which every teammate shares. */
  onMemory: () => void;
  onAccounts: () => void;
  onMakeDefault: () => void;
  onInherit?: () => void;
  onDelete: () => void;
  onOpenTicket?: (id: string) => void;
  onOpenHuddle?: (ticketId: string, huddleId?: string) => void;
  onStartMeeting: () => void;
}

export function TeammatePage({ slug, mate: m, only, boardJobs, usage, refresh, ais, refreshTeam, settings, onSettings, actions: a }: {
  slug: string;
  mate: Teammate;
  /** The board's only teammate: it can't be deleted. */
  only: boolean;
  /** The board's jobs (for each job's note). */
  boardJobs: TeammateJob[];
  /** The meetings it was in, on every board. */
  usage: TeamUsage | undefined;
  /** Changes when the list was read again: the places are read again too. */
  refresh: number;
  ais: TeamAi[] | null;
  refreshTeam: () => void;
  settings: boolean;
  onSettings: (settings: boolean) => void;
  actions: PageActions;
}) {
  const narrow = useMedia("(max-width: 959px)");
  const id = useId();
  const [retry, setRetry] = useState(0);
  const [error, setError] = useState("");
  const saved = useSavedAvatars();
  const [editing, setEditing] = useState(false);
  const mate = deskMate(m.name, { ai: m.runsOn.ai, name: m.label, saved });
  const [places, setPlaces] = useState<TeammatePlace[] | null>(null);
  useEffect(() => {
    let live = true;
    setPlaces(null);
    const load = () => api.teammateNow(slug, m.name).then(
      (n) => { if (live) { setPlaces(n.places); setError(""); } },
      (e) => { if (live) setError(String(e)); },
    );
    void load();
    const t = setInterval(() => { if (document.visibilityState === "visible") void load(); }, NOW_EVERY_MS);
    return () => { live = false; clearInterval(t); };
  }, [slug, m.name, refresh, retry]);
  const now = useNow();
  const handle = m.handle ?? m.name;
  const jobs = (m.jobs ?? []).map((j) => ({ ...j, note: j.note ?? boardJobs.find((b) => b.id === j.id)?.note }));
  // The usage counts every board; a teammate every board shares lists only this board's here.
  const meetings = (usage?.recent ?? []).filter((r) => !m.botId || r.board === slug).slice(0, 5);

  const edit = m.botId ? () => setEditing(true) : a.onEdit;
  const head = (main: ReactNode) => (
    <div className="tp-hd">
      <button type="button" className="tp-face" aria-label={`Edit name and face for @${handle}`} title="Edit name and face" onClick={edit}>
        <DeskFace mate={mate} state={m.canWork ? "plain" : "resting"} size={64} ai={false} />
      </button>
      <div className="tp-grow">
        <h2 className="tp-title">{m.label || handle}{m.isDefault && <span className="dk-tag">Default</span>}</h2>
        <p className="tp-muted">@{handle}</p>
        <p className="tp-muted">{runsOnText(m.runsOn)}</p>
        {!m.canWork && places?.length && m.why ? <p className="tp-muted">{m.why}</p> : null}
        {m.isDefault && <p className="tp-muted">Starts at every new desk.</p>}
      </div>
      <div className="tp-acts">
        {main}
        <button type="button" className="btn" onClick={edit}><PenIcon size={16} />Edit</button>
        <button type="button" className="btn" onClick={a.onStartMeeting}><HuddleIcon size={16} />Meeting</button>
      </div>
    </div>
  );
  const title = places?.length ? `Right now · ${places.length}` : "Right now";
  const rightNow = (
    <>
      <Section title={title} hideTitle={narrow}>
        {places === null ? error ? null : <p className="tp-quiet">Looking…</p> : places.length
          ? places.map((p, i) => <PlaceRow key={`${p.kind}:${p.ticketId}:${p.huddleId}:${p.chatId}:${i}`} p={p} now={now} actions={a} />)
          : <p className="tp-quiet">{nowhereText(m, clock, now)}</p>}
        {places && placesNote(places) && <p className="tp-note">{placesNote(places)}</p>}
      </Section>
      <Section title="Meetings">
        {meetings.length ? meetings.map((r) => {
          const here = r.board === slug;
          return (
            <Line key={`${r.board}/${r.huddle}`} title={r.title ?? r.ticket}
              sub={<><time dateTime={r.at} title={fullTime(r.at)}>{timeAgo(r.at)}</time>{here ? "" : ` · on ${r.board}`}</>}
              onClick={here && a.onOpenHuddle ? () => a.onOpenHuddle!(r.ticket, r.huddle) : undefined} />
          );
        }) : <p className="tp-quiet">Not in a meeting yet.</p>}
      </Section>
    </>
  );

  const jobRows = jobs.map((j) => (
    <Line key={j.id} lead={<JobIcon kind={j.kind} />} title={j.title} sub={j.off && j.note && j.note !== j.off ? `${j.note} · ${jobNote(j)}` : jobNote(j)} onClick={() => a.onJob(j)} warn={!!j.off} />
  ));
  const layout = ({ chat, status, setup, knowledge, routines, more }: ProfileParts) => {
    const extra = (
      <Section title="More">
        {more}
        {a.onInherit && <Line lead={<RestoreIcon size={16} />} title="Use core agent" onClick={a.onInherit} />}
        {only ? <p className="tp-quiet">@{handle} is your only teammate, so it can't be deleted.</p>
          : <Line lead={<TrashIcon size={16} />} title={`Delete @${handle}`} danger onClick={a.onDelete} />}
      </Section>
    );
    return (
      <>
        {head(chat)}
        {status}
        {error && <p role="alert" className="tp-alert">{error} <button className="btn" onClick={() => setRetry(retry + 1)}>Retry</button></p>}
        {narrow && <div className="segmented tp-switch" role="tablist" aria-label="Teammate">
          {[title, "Settings"].map((label, i) => {
            const active = settings === !!i;
            return <button type="button" key={i} id={id + "tab" + i} role="tab" aria-selected={active}
              aria-controls={id + i} tabIndex={active ? 0 : -1} className={active ? "on" : undefined}
              onClick={() => onSettings(!!i)} onKeyDown={(e) => {
                if (!["ArrowRight", "ArrowLeft", "Home", "End"].includes(e.key)) return;
                e.preventDefault();
                const next = e.key === "Home" ? false : e.key === "End" ? true : !settings;
                onSettings(next);
                document.getElementById(id + "tab" + Number(next))?.focus();
              }}>{label}</button>;
          })}
        </div>}
        <div className="tp-columns">
          <div id={id + 0} hidden={narrow && settings} role={narrow ? "tabpanel" : undefined}
            aria-labelledby={narrow ? id + "tab0" : undefined} tabIndex={narrow ? 0 : undefined}>
            {rightNow}
            {!narrow && extra}
          </div>
          <div id={id + 1} hidden={narrow && !settings} role={narrow ? "tabpanel" : undefined}
            aria-labelledby={narrow ? id + "tab1" : undefined} tabIndex={narrow ? 0 : undefined}>
            <Section title="Setup">
              {setup}
              {!only && !m.isDefault && <Line lead={<StarIcon size={16} />} title="Make default" onClick={a.onMakeDefault} />}
            </Section>
            <Section title="What it knows">{knowledge}<MemoryLine onClick={a.onMemory} /></Section>
            {!m.botId && <Section title="What it does"><Prompt text={m.prompt || m.does} /></Section>}
            {routines ?? (jobs.length > 0 && <Section title="What it does by itself">{jobRows}</Section>)}
            {narrow && extra}
          </div>
        </div>
      </>
    );
  };
  return m.botId ? (
    <>
      {editing && <EditAppearance key={m.botId} slug={slug} id={m.botId} onSaved={refreshTeam} onClose={() => setEditing(false)} />}
      <BotProfile key={`${slug}/${m.botId}`} slug={slug} id={m.botId} ais={ais} refreshTeam={refreshTeam}
        onAccounts={a.onAccounts} layout={layout} jobs={jobRows} hidden={narrow && !settings} />
    </>
  ) : layout({
    setup: <RunsOnLine m={m} onChange={a.onRunsOn} />,
    more: m.runsOn.ai === "claude" && <AccountsLine onClick={a.onAccounts} />,
  });
}

export type ProfileParts = {
  chat?: ReactNode;
  status?: ReactNode;
  setup?: ReactNode;
  knowledge?: ReactNode;
  routines?: ReactNode;
  more?: ReactNode;
};

/** A titled group of rows in one box. */
export function Section({ title, children, right, hideTitle }: { hideTitle?: boolean; title: string; children: ReactNode; right?: ReactNode }) {
  return (
    <section className="tp-sec" aria-label={title}>
      {!hideTitle && <div className="tp-sec-h"><h3>{title}</h3>{right}</div>}
      <div className="tp-box">{children}</div>
    </section>
  );
}

/** The row that leads to the Claude accounts: only for a teammate that runs on Claude. */
export function AccountsLine({ onClick }: { onClick: () => void }) {
  return <Line lead={<KeyIcon size={16} />} title="Claude accounts" onClick={onClick} />;
}

/** The row that leads to the memory: one for every teammate. */
export function MemoryLine({ onClick }: { onClick: () => void }) {
  return <Line lead={<MemoryIcon size={16} />} title="Shared memory" value="All teammates" onClick={onClick} />;
}

/** One row of a section: something on the left, a title and a grey line, a chevron or a button on the right. */
export function Line({ lead, title, sub, right, onClick, warn, value, danger }: { value?: ReactNode; danger?: boolean; lead?: ReactNode; title: ReactNode; sub?: ReactNode; right?: ReactNode; onClick?: () => void; warn?: boolean }) {
  const inner = (
    <>
      {lead}
      <span className="tp-ln-n"><span className="tp-ln-t">{title}</span>{sub != null && sub !== "" && <small className={warn ? "warn" : undefined}>{sub}</small>}</span>
      {value && <span className="tp-value">{value}</span>}
      {right !== undefined ? right : onClick && <ChevronRightIcon size={16} />}
    </>
  );
  return onClick && right === undefined
    ? <button type="button" className={danger ? "tp-ln danger-text" : "tp-ln"} onClick={onClick}>{inner}</button>
    : <div className="tp-ln">{inner}</div>;
}

function JobIcon({ kind }: { kind: TeammateJob["kind"] }) {
  return <span className="tp-ico" aria-hidden="true">{kind === "alerts" ? <BellIcon size={16} /> : kind === "small" ? <PenIcon size={16} /> : <ClockIcon size={16} />}</span>;
}

export function PlaceRow({ p, now, actions: a }: { p: TeammatePlace; now: number; actions: PageActions }) {
  const needs = placeNeeds(p);
  const open = p.kind === "meeting" && p.ticketId && a.onOpenHuddle ? () => a.onOpenHuddle!(p.ticketId!, p.huddleId ?? undefined)
    : p.ticketId && a.onOpenTicket ? () => a.onOpenTicket!(p.ticketId!) : undefined;
  const steps = p.kind === "meeting" && needs ? null : stepText(p);
  const state = placeState(p);
  const tone = needs ? "needs" : state === "done" ? "done" : p.state === "working" ? "working" : "waiting";
  const detail = placeNote(p, clock, now);
  const note = p.kind === "meeting" && !needs && p.state !== "rest"
    ? `${state === "done" ? "Done" : p.state === "working" ? "Working" : "In a meeting"} · ${detail}` : detail;
  return (
    <Line lead={<span aria-hidden className={"tp-dot " + tone} />} title={p.title}
      sub={steps && !note.includes(steps) ? `${note}, step ${steps}` : note} warn={needs}
      right={needs && open ? <button type="button" className="btn primary" onClick={open}>{placeNeed(p).button}</button> : undefined}
      onClick={needs ? undefined : open} />
  );
}

function RunsOnLine({ m, onChange }: { m: Teammate; onChange: () => void }) {
  const r = m.runsOn;
  const model = r.modelLabel && r.modelLabel !== r.aiName ? r.modelLabel.replace(new RegExp(`^${r.aiName} `), "") : null;
  const title = [SOFTWARE[r.ai] ?? r.aiName, model, r.effort && `${r.effort} effort`].filter(Boolean).join(", ");
  const sub = !m.canWork && m.why ? m.why : null;

  return <Line lead={<BoltIcon size={16} />} title="Runs on" value={title} sub={sub} onClick={onChange} warn={!m.canWork && !m.restsTill} />;
}

/** Its instructions: the first lines, with Show all for a long one. */
function Prompt({ text }: { text: string }) {
  const [all, setAll] = useState(false);
  const long = text.length > 320;
  return (
    <div className="tp-prompt">
      <p className={long && !all ? "clamp" : undefined}>{text}</p>
      {long && <button type="button" className="tp-link" onClick={() => setAll(!all)} aria-expanded={all}>{all ? "Show less" : "Show all"}</button>}
    </div>
  );
}
