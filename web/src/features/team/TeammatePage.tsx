// A teammate's page: its face, name and what it runs on, Chat and Start a meeting; Right now (every place it is, with
// Answer where the user is needed), How it works (what it runs on, its instructions, Memory), Routines, Jobs, Meetings, and Make default / Delete
// at the end. Every change opens a sheet that the Team page owns (TeamSheets.tsx) or the profile does (BotProfile.tsx).
import { useEffect, useState, type ReactNode } from "react";
import { api, type TeamAi, type Teammate, type TeammateJob, type TeammatePlace, type TeamUsage } from "../../lib/api";
import { BellIcon, ChevronRightIcon, ClockIcon, PenIcon } from "../../components/icons";
import { usePhone } from "../../hooks/usePhone";
import { useNow } from "../../hooks/useNow";
import { fullTime, timeAgo } from "../../lib/time";
import { clockTime } from "../usage/limitText";
import { EditAppearance } from "./EditAppearance";
import { useSavedAvatars } from "../avatar/AvatarFace";
import { DeskEdge } from "../desk/DeskEdge";
import { DeskFace } from "../desk/DeskFace";
import { deskMate } from "../desk/desk";
import { SOFTWARE } from "../joining/joinText";
import { BotProfile } from "./BotProfile";
import { jobNote, nowhereText, placeNeeds, placeNote, placesNote, placeState, runsOnText, stepsDone, stepText } from "./teamPageText";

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

export function TeammatePage({ slug, mate: m, only, boardJobs, usage, refresh, ais, refreshTeam, actions: a }: {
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
  actions: PageActions;
}) {
  const phone = usePhone();
  const saved = useSavedAvatars();
  const [editing, setEditing] = useState(false);
  const mate = deskMate(m.name, { ai: m.runsOn.ai, name: m.label, saved });
  const [places, setPlaces] = useState<TeammatePlace[] | null>(null);
  useEffect(() => {
    let live = true;
    setPlaces(null);
    const load = () => api.teammateNow(slug, m.name).then((n) => { if (live) setPlaces(n.places); }).catch(() => { if (live) setPlaces((p) => p ?? []); });
    void load();
    const t = setInterval(() => { if (document.visibilityState === "visible") void load(); }, NOW_EVERY_MS);
    return () => { live = false; clearInterval(t); };
  }, [slug, m.name, refresh]);
  const now = useNow();
  const handle = m.handle ?? m.name;
  const jobs = (m.jobs ?? []).map((j) => ({ ...j, note: j.note ?? boardJobs.find((b) => b.id === j.id)?.note }));
  // The usage counts every board; a teammate every board shares lists only this board's here.
  const meetings = (usage?.recent ?? []).filter((r) => !m.botId || r.board === slug).slice(0, 5);

  const head = (main: ReactNode) => (
    <div className="tp-hd">
      {m.botId ? (
        <button type="button" className="tp-face" aria-label={`Edit name and face for @${handle}`} title="Edit name and face" onClick={() => setEditing(true)}>
          <DeskFace mate={mate} state={m.canWork ? "plain" : "resting"} size={64} ai={false} />
        </button>
      ) : <DeskFace mate={mate} state={m.canWork ? "plain" : "resting"} size={64} ai={false} />}
      <div className="tp-grow">
        <h2 className="tp-title">@{handle}{m.isDefault && <span className="dk-tag">Default</span>}</h2>
        <p className="tp-muted">{m.label && m.label.toLowerCase() !== handle.toLowerCase() ? `${m.label} · ` : ""}Runs on {runsOnText(m.runsOn)}</p>
        {m.isDefault && <p className="tp-muted">Starts at every new desk.</p>}
      </div>
      <div className="tp-acts">
        {main}
        {m.botId && <button type="button" className="btn" onClick={() => setEditing(true)}><PenIcon size={16} />Edit</button>}
        <button type="button" className="btn" onClick={a.onStartMeeting}>Start a meeting</button>
      </div>
    </div>
  );
  const rightNow = (
    <Section title="Right now">
      {places === null ? <p className="tp-quiet">Looking…</p> : places.length
        ? places.map((p, i) => <PlaceRow key={`${p.kind}:${p.ticketId}:${p.huddleId}:${p.chatId}:${i}`} p={p} mate={mate} phone={phone} now={now} actions={a} />)
        : <p className="tp-quiet">{nowhereText(m, clock, now)}</p>}
      {places && placesNote(places) && <p className="tp-note">{placesNote(places)}</p>}
    </Section>
  );
  const rest = (
    <>
      {jobs.length > 0 && (
        <Section title="Jobs">
          {jobs.map((j) => (
            <Line key={j.id} lead={<JobIcon kind={j.kind} />} title={j.title} sub={jobNote(j)} onClick={() => a.onJob(j)} warn={!!j.off} />
          ))}
        </Section>
      )}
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

  return (
    <>
      {editing && m.botId && <EditAppearance key={m.botId} slug={slug} id={m.botId} onSaved={refreshTeam} onClose={() => setEditing(false)} />}
      {m.botId ? (
        <BotProfile key={`${slug}/${m.botId}`} slug={slug} id={m.botId} ais={ais} refreshTeam={refreshTeam} onMemory={a.onMemory} onAccounts={a.onAccounts} head={head} now={rightNow}>{rest}</BotProfile>
      ) : (
        <>
          {head(<button type="button" className="btn primary" onClick={a.onEdit}>Edit</button>)}
          {rightNow}
          <Section title="How it works">
            <RunsOnLine m={m} phone={phone} onChange={a.onRunsOn} />
            {m.runsOn.ai === "claude" && <AccountsLine onClick={a.onAccounts} />}
            <MemoryLine onClick={a.onMemory} />
          </Section>
          <Section title="What it does"><Prompt text={m.prompt || m.does} /></Section>
          {rest}
        </>
      )}
      <div className="tp-tail">
        {a.onInherit && <button type="button" className="btn" onClick={a.onInherit}>Use core agent</button>}
        {!only && !m.isDefault && <button type="button" className="btn" onClick={a.onMakeDefault}>Make default</button>}
        {only ? <p className="tp-muted">@{handle} is your only teammate, so it can't be deleted.</p>
          : <button type="button" className="btn danger-text" onClick={a.onDelete}>Delete @{handle}</button>}
      </div>
    </>
  );
}

/** A titled group of rows in one box. */
export function Section({ title, children, right }: { title: string; children: ReactNode; right?: ReactNode }) {
  return (
    <section className="tp-sec" aria-label={title}>
      <div className="tp-sec-h"><h3>{title}</h3>{right}</div>
      <div className="tp-box">{children}</div>
    </section>
  );
}

/** The row that leads to the Claude accounts: only for a teammate that runs on Claude. */
export function AccountsLine({ onClick }: { onClick: () => void }) {
  return <Line title="Accounts" sub="Add or switch Claude accounts. Opens Defaults." onClick={onClick} />;
}

/** The row that leads to the memory: one for every teammate. */
export function MemoryLine({ onClick }: { onClick: () => void }) {
  return <Line title="Memory" sub="Shared with every teammate. Opens the Memory page." onClick={onClick} />;
}

/** One row of a section: something on the left, a title and a grey line, a chevron or a button on the right. */
export function Line({ lead, title, sub, right, onClick, warn }: { lead?: ReactNode; title: ReactNode; sub?: ReactNode; right?: ReactNode; onClick?: () => void; warn?: boolean }) {
  const inner = (
    <>
      {lead}
      <span className="tp-ln-n"><span className="tp-ln-t">{title}</span>{sub != null && sub !== "" && <small className={warn ? "warn" : undefined}>{sub}</small>}</span>
      {right !== undefined ? right : onClick && <ChevronRightIcon size={16} />}
    </>
  );
  return onClick && right === undefined
    ? <button type="button" className="tp-ln" onClick={onClick}>{inner}</button>
    : <div className="tp-ln">{inner}</div>;
}

function JobIcon({ kind }: { kind: TeammateJob["kind"] }) {
  return <span className="tp-ico" aria-hidden="true">{kind === "alerts" ? <BellIcon size={16} /> : kind === "small" ? <PenIcon size={16} /> : <ClockIcon size={16} />}</span>;
}

function PlaceRow({ p, mate, phone, now, actions: a }: { p: TeammatePlace; mate: ReturnType<typeof deskMate>; phone: boolean; now: number; actions: PageActions }) {
  const needs = placeNeeds(p);
  const open = p.kind === "meeting" && p.ticketId && a.onOpenHuddle ? () => a.onOpenHuddle!(p.ticketId!, p.huddleId ?? undefined)
    : p.ticketId && a.onOpenTicket ? () => a.onOpenTicket!(p.ticketId!) : undefined;
  const steps = stepText(p);
  const state = placeState(p);
  const right = needs && open ? <button type="button" className="btn" onClick={open}>Answer</button>
    : steps && !phone ? <span className="tp-step">{steps}<DeskEdge steps={p.steps ?? 0} done={stepsDone(p)} kind={state === "resting" ? "resting" : "working"} size="mini" still /></span>
    : undefined;
  return (
    <Line lead={<DeskFace mate={mate} state={state} size={48} ai={false} still={state !== "working"} />} title={p.title}
      sub={placeNote(p, clock, now)} warn={needs} right={right} onClick={needs ? undefined : open} />
  );
}

/** "Claude Code, Opus 5.5, high effort"; desktop: Change; phone: the whole row. */
function RunsOnLine({ m, phone, onChange }: { m: Teammate; phone: boolean; onChange: () => void }) {
  const saved = useSavedAvatars();
  const r = m.runsOn;
  const model = r.modelLabel && r.modelLabel !== r.aiName ? r.modelLabel.replace(new RegExp(`^${r.aiName} `), "") : null;
  const title = [SOFTWARE[r.ai] ?? r.aiName, model, r.effort && `${r.effort} effort`].filter(Boolean).join(", ");
  const sub = !m.canWork && m.why ? m.why : null;

  return phone
    ? <Line lead={null} title={title} sub={sub} onClick={onChange} warn={!m.canWork && !m.restsTill} />
    : <Line lead={null} title={title} sub={sub} warn={!m.canWork && !m.restsTill} right={<button type="button" className="btn" onClick={onChange}>Change</button>} />;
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
