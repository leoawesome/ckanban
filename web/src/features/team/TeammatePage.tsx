// A teammate's page: the close-up desk, then Right now (every place it is, with Answer where the user is needed), Jobs,
// Runs on, What it does, Memory, its meetings, and Make default / Delete at the end. Every change opens a sheet that the
// Team tab owns (TeamSheets.tsx); this page only reads.
import { useEffect, useState, type ReactNode } from "react";
import { api, type Teammate, type TeammateJob, type TeammatePlace, type TeamUsage } from "../../lib/api";
import { BellIcon, ChevronRightIcon, ClockIcon, PenIcon } from "../../components/icons";
import { usePhone } from "../../hooks/usePhone";
import { useNow } from "../../hooks/useNow";
import { fullTime, timeAgo } from "../../lib/time";
import { useSavedAvatars } from "../avatar/AvatarFace";
import { CloseUpDesk } from "../desk/CloseUpDesk";
import { DeskEdge } from "../desk/DeskEdge";
import { DeskFace } from "../desk/DeskFace";
import { deskMate } from "../desk/desk";
import { SOFTWARE } from "../joining/joinText";
import { useClaudeAccounts } from "../claudeAccounts/useClaudeAccounts";
import type { UsageResult } from "../usage/usage";
import { clockTime } from "../usage/limitText";
import { accountsLine, nowhereText, placeNeeds, placeNote, placesNote, placeState, plural, stepText } from "./teamPageText";

const clock = (iso: string) => clockTime(iso);
/** The page asks again where the teammate is this often while it is open (a cheap read from memory on the server). */
const NOW_EVERY_MS = 20_000;

export interface PageActions {
  onEdit: () => void;
  onRunsOn: () => void;
  onJob: (job: TeammateJob) => void;
  onLearned: () => void;
  onShared: () => void;
  onMakeDefault: () => void;
  onInherit?: () => void;
  onDelete: () => void;
  onOpenTicket?: (id: string) => void;
  onOpenHuddle?: (ticketId: string, huddleId?: string) => void;
  onStartMeeting: () => void;
}

export function TeammatePage({ slug, mate: m, only, boardJobs, shared, usage, refresh, actions: a }: {
  slug: string;
  mate: Teammate;
  /** The board's only teammate: it can't be deleted. */
  only: boolean;
  /** The board's jobs (for each job's note). */
  boardJobs: TeammateJob[];
  /** How many lines every teammate knows (null while loading). */
  shared: number | null;
  /** The meetings it was in, on every board. */
  usage: TeamUsage | undefined;
  /** Changes when the list was read again: the places are read again too. */
  refresh: number;
  actions: PageActions;
}) {
  const phone = usePhone();
  const saved = useSavedAvatars();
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
  const resting = !m.canWork;
  const jobs = (m.jobs ?? []).map((j) => ({ ...j, note: j.note ?? boardJobs.find((b) => b.id === j.id)?.note }));
  const doesLine = m.isDefault ? `${m.does.replace(/[.\s]+$/, "")}. Starts at every new desk.` : m.does;

  return (
    <div className="tp-page">
      <CloseUpDesk mate={mate} state={resting ? "resting" : "plain"} height={phone ? 150 : 208} />
      <div className="tp-in">
        <div className="tp-hd">
          <div className="tp-grow">
            <h3 className="tp-title">@{m.name}{m.isDefault && <>{" "}<span className="dk-tag">Default</span></>}</h3>
            <p className="tp-muted">{doesLine}</p>
          </div>
          <button type="button" className="btn" onClick={a.onEdit}>Edit</button>
        </div>

        <Section title="Right now">
          {places === null ? <p className="tp-muted">Looking…</p> : places.length ? (
            <>
              {places.map((p, i) => <PlaceRow key={`${p.kind}:${p.ticketId}:${p.huddleId}:${p.chatId}:${i}`} p={p} mate={mate} phone={phone} now={now} actions={a} />)}
              {placesNote(places) && <p className="tp-note">{placesNote(places)}</p>}
            </>
          ) : <p className="tp-quiet">{nowhereText(m, clock, now)}</p>}
        </Section>

        {jobs.length > 0 && (
          <Section title="Jobs">
            {jobs.map((j) => (
              <Line key={j.id} lead={<JobIcon kind={j.kind} />} title={j.title} sub={j.off ?? j.note} onClick={() => a.onJob(j)} warn={!!j.off} />
            ))}
          </Section>
        )}

        <Section title="Runs on">
          <RunsOnLine m={m} phone={phone} onChange={a.onRunsOn} />
        </Section>

        <Section title="What it does">
          <Prompt text={m.prompt || m.does} />
        </Section>

        <Section title="Memory">
          <Line title={m.learned ? `Learned ${plural(m.learned, "thing")}` : "Nothing learned yet"}
            sub={m.learned ? `Only @${m.name} gets these` : "It learns from your corrections and meetings"} onClick={a.onLearned} />
          <Line title={shared === null ? "Knows what every teammate knows" : `Knows ${plural(shared, "shared thing")}`} sub="Every teammate gets these" onClick={a.onShared} />
        </Section>

        <Section title="Meetings">
          {usage?.recent.length ? usage.recent.slice(0, 5).map((r) => {
            const here = r.board === slug;
            return (
              <Line key={`${r.board}/${r.huddle}`} title={r.title ?? r.ticket}
                sub={<><time dateTime={r.at} title={fullTime(r.at)}>{timeAgo(r.at)}</time>{here ? "" : ` · on ${r.board}`}</>}
                onClick={here && a.onOpenHuddle ? () => a.onOpenHuddle!(r.ticket, r.huddle) : undefined} />
            );
          }) : <p className="tp-quiet">Not in a meeting yet.</p>}
          <div className="tp-act"><button type="button" className="btn" onClick={a.onStartMeeting}>Start a meeting with @{m.name}</button></div>
        </Section>

        <div className="tp-tail">
          {a.onInherit && <button type="button" className="tp-link" onClick={a.onInherit}>Use core agent</button>}
          {only ? <p className="tp-muted">@{m.name} is your only teammate, so it can't be deleted.</p> : (
            <>
              {!m.isDefault && <button type="button" className="tp-link" onClick={a.onMakeDefault}>Make default</button>}
              <button type="button" className="tp-link del" onClick={a.onDelete}>Delete @{m.name}</button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="tp-sec" aria-label={title}>
      <h4>{title}</h4>
      <div>{children}</div>
    </section>
  );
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
    : steps && !phone ? <span className="tp-step">{steps}<DeskEdge steps={p.steps ?? 0} done={p.step ?? 0} kind={state === "resting" ? "resting" : "working"} size="mini" still /></span>
    : undefined;
  return (
    <Line lead={<DeskFace mate={mate} state={state} size={48} ai={false} still={state !== "working"} />} title={p.title}
      sub={placeNote(p, clock, now)} warn={needs} right={right} onClick={needs ? undefined : open} />
  );
}

/** "Claude Code, Opus 5.5, high effort" and its accounts with their use; desktop: Change; phone: the whole row. */
function RunsOnLine({ m, phone, onChange }: { m: Teammate; phone: boolean; onChange: () => void }) {
  const saved = useSavedAvatars();
  const accounts = useClaudeAccounts();
  const r = m.runsOn;
  const model = r.modelLabel && r.modelLabel !== r.aiName ? r.modelLabel.replace(new RegExp(`^${r.aiName} `), "") : null;
  const title = [SOFTWARE[r.ai] ?? r.aiName, model, r.effort && `${r.effort} effort`].filter(Boolean).join(", ");
  // Account A's use isn't in the accounts list; asked for only when a line about accounts is shown.
  const shown = r.ai === "claude" && (!!m.account || (accounts?.accounts.length ?? 0) > 1);
  const [aUsage, setAUsage] = useState<UsageResult | null>(null);
  useEffect(() => {
    if (!shown) return;
    let gone = false;
    api.usage(false).then((u) => { if (!gone) setAUsage(u); }, () => {});
    return () => { gone = true; };
  }, [shown]);
  let sub = shown ? accountsLine(m.account ? { id: m.account, name: m.accountName ?? m.account } : null, accounts, aUsage) : null;
  if (!m.canWork && m.why) sub = [m.why.replace(/\.$/, ""), sub].filter(Boolean).join(". ");
  const face = <DeskFace mate={deskMate(r.ai, { saved })} size={28} ai={false} still />;
  return phone
    ? <Line lead={face} title={title} sub={sub} onClick={onChange} warn={!m.canWork && !m.restsTill} />
    : <Line lead={face} title={title} sub={sub} warn={!m.canWork && !m.restsTill} right={<button type="button" className="btn" onClick={onChange}>Change</button>} />;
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
