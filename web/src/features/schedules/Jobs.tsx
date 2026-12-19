import { useState } from "react";
import { api, type Job, type Ticket } from "../../lib/api";
import { commandResult, jobDate, jobDoes, jobInstant, jobOffset, jobWhen, localInput, STATE_LABEL } from "./jobText";
import { Pager, ListFeedback, useRoutinePage } from "./RoutinePage";
import { useBadge, type BadgeReader } from "./jobBadges";
import { useNow } from "../../hooks/useNow";
import { TicketText } from "../../components/TicketText";

const STATE_TONE: Record<Job["state"], string> = {
  scheduled: "sched", running: "running", done: "ok", failed: "failed", cancelled: "stopped", skipped: "stopped",
};

/** Runs a job action, keeping which button is busy and the last error. */
function useJobAct() {
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const act = async (key: string, fn: () => Promise<unknown>) => {
    setBusy(key);
    setErr(null);
    try {
      await fn();
      return true;
    } catch (e: any) {
      setErr(e.message);
      return false;
    } finally {
      setBusy(null);
    }
  };
  return { busy, err, act };
}

/** The ticket that scheduled the job, as a link; "you" when nobody's run did. */
function Source({ job, tickets, onOpenTicket }: { job: Job; tickets: Ticket[]; onOpenTicket: (id: string) => void }) {
  if (!job.sourceTicketId) return <span className="muted small">Scheduled by you</span>;
  const t = tickets.find((x) => x.id === job.sourceTicketId);
  if (!t) return <span className="muted small">Scheduled by a ticket that's gone</span>;
  return (
    <span className="muted small job-source">
      Scheduled by <button className="link-btn sched-ticket" onClick={() => onOpenTicket(t.id)} title={t.title}>{t.title}</button>
    </span>
  );
}

const CHANGED_WORD: Record<NonNullable<Job["changedBy"]>["action"], string> = { changed: "Changed", cancelled: "Cancelled", "run now": "Started early" };

/** The ticket whose run last changed, cancelled or started the job, as a link (nothing when the user did). */
function ChangedBy({ job, tickets, onOpenTicket }: { job: Job; tickets: Ticket[]; onOpenTicket: (id: string) => void }) {
  const c = job.changedBy;
  if (!c) return null;
  const t = tickets.find((x) => x.id === c.ticketId);
  return (
    <span className="muted small job-source">
      {CHANGED_WORD[c.action] ?? "Changed"} by {t
        ? <button className="link-btn sched-ticket" onClick={() => onOpenTicket(t.id)} title={t.title}>{t.title}</button>
        : "a ticket that's gone"} · {jobDate(c.at)}
    </span>
  );
}

/** What a finished job left: the ticket it started, or the command's exit code and output. */
function Result({ job, tickets, onOpenTicket }: { job: Job; tickets: Ticket[]; onOpenTicket: (id: string) => void }) {
  const r = job.result;
  if (!r) return null;
  const made = r.ticketId ? tickets.find((t) => t.id === r.ticketId) : undefined;
  const cmd = commandResult(job);
  return (
    <div className="job-result">
      {r.ticketId && (made
        ? <span className="small">Started <button className="link-btn sched-ticket" onClick={() => onOpenTicket(made.id)} title={made.title}>{made.title}</button></span>
        : <span className="muted small">Its ticket was deleted</span>)}
      {cmd && <span className="small">{cmd}</span>}
      {r.message && !cmd && job.state !== "done" && <span className={job.state === "failed" ? "mcp-msg" : "muted small"}>{r.message}</span>}
      {!!r.output && (
        <details className="mcp-details job-output">
          <summary>Output</summary>
          <pre><TicketText noTitle text={r.output} /></pre>
        </details>
      )}
    </div>
  );
}

function timeDraft(original: string) {
  const now = Date.now();
  // Round the instant, not the wall clock, so a suggestion in the second
  // occurrence of a repeated hour keeps its offset.
  const initial = Date.parse(original) > now ? original
    : new Date(Math.floor(now / 60_000) * 60_000 + 3600_000).toISOString();
  return { original, initial, minute: localInput(initial) };
}

/** Pick a new time for a job. */
function ChangeTime({ slug, job, onDone }: { slug: string; job: Job; onDone: () => void }) {
  const [draft, setDraft] = useState(() => timeDraft(job.at));
  const { busy, err, act } = useJobAct();
  const conflict = draft.original !== job.at;
  const at = jobInstant(draft.initial, draft.minute);
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!at || busy || conflict) return;
    if ((draft.initial === job.at && at === job.at) || await act("save", () => api.updateJob(slug, job.id, { at }))) onDone();
  };
  return (
    <form className="job-time" onSubmit={save}>
      <label>
        <span className="small" aria-live="polite">New time · {zone}{at && ` (${jobOffset(at)})`}</span>
        <input type="datetime-local" value={draft.minute} required disabled={!!busy} aria-invalid={!at}
          onChange={(e) => setDraft({ ...draft, minute: e.target.value })} autoFocus />
      </label>
      <button type="submit" className="btn small primary" disabled={!at || !!busy || conflict}>{busy ? "Saving…" : "Save"}</button>
      <button type="button" className="btn small ghost" disabled={!!busy} onClick={onDone}>Cancel</button>
      {conflict && <>
        <div className="form-error" role="alert">The scheduled time changed elsewhere. Use the latest time before editing again.</div>
        <button type="button" className="btn small" disabled={!!busy} onClick={() => setDraft(timeDraft(job.at))}>Use latest time</button>
      </>}
      {!at && <div className="form-error" role="alert">Choose a valid date and time in {zone}.</div>}
      {at && err && <div className="form-error" role="alert">{err}</div>}
    </form>
  );
}

/** One job: name, when it runs, what it does, who scheduled it, its state, and Run now / Change time / Cancel. */
export function JobRow({ slug, job, tickets, onOpenTicket, showSource = true }: {
  slug: string; job: Job; tickets: Ticket[]; onOpenTicket: (id: string) => void; showSource?: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const { busy, err, act } = useJobAct();
  const open = job.state === "scheduled";
  const what = job.action.kind === "ticket" ? job.action.title : job.action.command;
  return (
    <div className="sched-item job-item">
      <div className="mcp-row job-row">
        <div className="mcp-main">
          <div className="mcp-name">
            <span>{job.name}</span>
            <span className={`badge ${STATE_TONE[job.state]}`}>{job.state === "running" && <span className="spinner" />} {STATE_LABEL[job.state]}</span>
          </div>
          <div className="sched-when" title={new Date(job.at).toLocaleString()}>
            {open ? jobWhen(job.at) : job.firedAt ? <>Ran {jobDate(job.firedAt)}</> : <>Was due {jobDate(job.at)}</>}
          </div>
          <div className="muted small job-does" title={what}>
            {jobDoes(job)}: {job.action.kind === "command" ? <code>{what}</code> : what}
          </div>
          {showSource && <Source job={job} tickets={tickets} onOpenTicket={onOpenTicket} />}
          <ChangedBy job={job} tickets={tickets} onOpenTicket={onOpenTicket} />
          {!open && job.state !== "running" && <Result job={job} tickets={tickets} onOpenTicket={onOpenTicket} />}
          {err && <div className="form-error">{err}</div>}
        </div>
        {open && !editing && (
          <div className="mcp-actions job-actions">
            <button className="btn small" disabled={!!busy} onClick={() => act("run", () => api.runJobNow(slug, job.id))}>
              {busy === "run" ? "Starting…" : "Run now"}
            </button>
            <button className="btn small ghost" disabled={!!busy} onClick={() => setEditing(true)}>Change time</button>
            <button className="btn small ghost danger" disabled={!!busy} onClick={() => act("cancel", () => api.cancelJob(slug, job.id))}>{busy === "cancel" ? "Cancelling…" : "Cancel job"}</button>
          </div>
        )}
      </div>
      {editing && open && <ChangeTime slug={slug} job={job} onDone={() => setEditing(false)} />}
    </div>
  );
}

/** The Schedules dialog's Upcoming list: one-time jobs; filter: only one ticket's. */
export function UpcomingJobs({ slug, tick, tickets, filter, onFilter, onOpenTicket }: {
  slug: string;
  tick: number;
  tickets: Ticket[];
  filter: string | null;
  onFilter: (ticketId: string | null) => void;
  onOpenTicket: (id: string) => void;
}) {
  const [showOver, setShowOver] = useState(false);
  const refresh = tick + ":" + useNow();
  const upcoming = useRoutinePage(slug, refresh, offset => api.jobPage(slug, offset, filter));
  const count = upcoming.page?.finished ?? 0;
  const finished = useRoutinePage(slug, refresh, offset => api.jobPage(slug, offset, filter, true), showOver && count > 0);
  const open = upcoming.page?.rows;
  const filterTicket = filter ? tickets.find((t) => t.id === filter) : undefined;
  const row = (j: Job) => <JobRow key={j.id} slug={slug} job={j} tickets={tickets} onOpenTicket={onOpenTicket} showSource={!filter} />;
  return (
    <div className="jobs">
      {filter && (
        <div className="job-filter">
          <span className="small">Scheduled by <b>{filterTicket?.title ?? "a deleted ticket"}</b></span>
          <button className="link-btn small" onClick={() => onFilter(null)}>Show all</button>
        </div>
      )}
      <ListFeedback name="Upcoming" read={upcoming} loaded={!!open} />
      {open && open.length > 0 && <div className="mcp-section">{open.map(row)}</div>}
      {open && !open.length && (
        <div className="muted small">
          Nothing scheduled{filter ? " by this ticket" : ""}. Ask your teammate in a ticket to do something once at a set time, e.g. "post this on Tuesday at 22:00".
        </div>
      )}
      <Pager label="Upcoming jobs" page={upcoming.page} move={upcoming.move} />
      {count > 0 && (
        <>
          <button className="link-btn small job-over-toggle" aria-expanded={showOver} onClick={() => setShowOver((s) => !s)}>
            {showOver ? "Hide" : "Show"} finished ({count}, last 7 days)
          </button>
          {showOver && <div className="mcp-section">
            <ListFeedback name="Finished" read={finished} loaded={!!finished.page} />
            {finished.page?.rows.map(row)}
            <Pager label="Finished jobs" page={finished.page} move={finished.move} />
          </div>}
        </>
      )}
    </div>
  );
}

/** "⏰ 5 scheduled" on the ticket that scheduled them (card and drawer); the next one is in the tooltip. */
type ChipProps = { ticketId: string; onOpen?: (ticketId: string) => void };
export function TicketJobChip({ jobs, ...props }: ChipProps & { jobs?: BadgeReader }) {
  const badge = useBadge(jobs, props.ticketId);
  return badge ? <JobChip badge={badge} {...props} /> : null;
}

export function JobChip({ badge, ticketId, onOpen }: ChipProps & { badge: NonNullable<ReturnType<typeof useBadge>> }) {
  const chip = { label: badge.count + " scheduled", title: "Next: " + badge.name + ", " + jobWhen(badge.at, Date.now()) };
  return (
    <button type="button" className="badge job-chip" title={`${chip.title}. Click to see them.`} aria-label={`${chip.label}. ${chip.title}`}
      onClick={(e) => { e.stopPropagation(); onOpen?.(ticketId); }} onKeyDown={(e) => e.stopPropagation()}>
      {/* On a phone's ticket header only the clock and the count show ("⏰ 1"). */}
      <span aria-hidden>⏰</span> {chip.label.replace(/ .*/, "")}<span className="job-chip-word">{chip.label.replace(/^\S+/, "")}</span>
    </button>
  );
}
