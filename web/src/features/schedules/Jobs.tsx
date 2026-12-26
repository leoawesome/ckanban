import { useEffect, useRef, useState } from "react";
import { api, type Job, type Ticket } from "../../lib/api";
import { commandResult, jobDate, jobDoes, jobInstant, jobOffset, jobRan, jobState, jobWhen, localInput } from "./jobText";
import { Pager, ListFeedback, useRoutinePage } from "./RoutinePage";
import { useBadge, type BadgeReader } from "./jobBadges";
import { ALL_BOARDS, BoardErrors, BoardMark, boardOf, byBoard, itemKey, ownBoard, type BoardName } from "./boards";
import { useNow } from "../../hooks/useNow";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { ClockIcon } from "../../components/icons";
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

/** A ticket the job names: from the board shown, else the title the page read sent (another board, an unloaded Done one). */
function named(job: Job, tickets: Ticket[], id?: string | null) {
  if (!id) return undefined;
  const title = tickets.find((t) => t.id === id)?.title ?? job.tickets?.[id];
  return title === undefined ? undefined : { id, title };
}

/** The ticket that scheduled the job, as a link; "you" when nobody's run did. */
function Source({ job, tickets, onOpenTicket }: { job: Job; tickets: Ticket[]; onOpenTicket: (id: string) => void }) {
  if (!job.sourceTicketId) return <span className="muted small">Scheduled by you</span>;
  const t = named(job, tickets, job.sourceTicketId);
  if (!t) return <span className="muted small">Scheduled by a ticket that's gone</span>;
  return (
    <span className="muted small job-source">
      <span className="job-by">Scheduled by</span> <button className="link-btn sched-ticket" onClick={() => onOpenTicket(t.id)} title={t.title}>{t.title}</button>
    </span>
  );
}

const CHANGED_WORD: Record<NonNullable<Job["changedBy"]>["action"], string> = { changed: "Changed", cancelled: "Cancelled", "run now": "Started early" };

/** The ticket whose run last changed, cancelled or started the job, as a link (nothing when the user did). */
function ChangedBy({ job, tickets, onOpenTicket }: { job: Job; tickets: Ticket[]; onOpenTicket: (id: string) => void }) {
  const c = job.changedBy;
  if (!c) return null;
  const t = named(job, tickets, c.ticketId);
  return (
    <span className="muted small job-source">
      <span className="job-by">{CHANGED_WORD[c.action] ?? "Changed"} by</span> {t
        ? <button className="link-btn sched-ticket" onClick={() => onOpenTicket(t.id)} title={t.title}>{t.title}</button>
        : "a ticket that's gone"} <span className="job-by">· {jobDate(c.at)}</span>
    </span>
  );
}

/** What a finished job left: the ticket it started, or the command's exit code and output. */
function Result({ job, tickets, onOpenTicket }: { job: Job; tickets: Ticket[]; onOpenTicket: (id: string) => void }) {
  const r = job.result;
  if (!r) return null;
  const made = named(job, tickets, r.ticketId);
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
function ChangeTime({ slug, job, onDone, onDirty }: { slug: string; job: Job; onDone: () => void; onDirty?: (dirty: boolean) => void }) {
  const [draft, setDraft] = useState(() => timeDraft(job.at));
  const { busy, err, act } = useJobAct();
  const conflict = draft.original !== job.at;
  const at = jobInstant(draft.initial, draft.minute);
  const dirty = draft.minute !== localInput(draft.initial);
  useEffect(() => onDirty?.(dirty), [dirty]);
  useEffect(() => () => onDirty?.(false), []);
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
export function JobRow({ slug, job, tickets, onOpenTicket, showSource = true, onDirty, onCancel }: {
  slug: string; job: Job; tickets: Ticket[]; onOpenTicket: (id: string) => void; showSource?: boolean; onDirty?: (dirty: boolean) => void;
  /** Cancel job was pressed: the list asks first. */
  onCancel: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const { busy, err, act } = useJobAct();
  const open = job.state === "scheduled";
  const reminder = job.action.kind === "reminder";
  const what = job.action.kind === "ticket" ? job.action.title : job.action.kind === "command" ? job.action.command : null;
  return (
    <div className="sched-item job-item">
      <div className="mcp-row job-row">
        <div className="mcp-main">
          <div className="mcp-name">
            {/* A reminder is its words, all of them; its name may be cut. */}
            <span>{job.action.kind === "reminder" ? job.action.text : job.name}</span>
            <span className={`badge ${STATE_TONE[job.state]}`}>{job.state === "running" && <span className="spinner" />} {jobState(job)}</span>
          </div>
          <div className="sched-when" title={new Date(job.at).toLocaleString()}>
            {open ? jobWhen(job.at) : jobRan(job)}
          </div>
          <div className="muted small job-does" title={what ?? undefined}>
            {jobDoes(job)}{what !== null && ": "}{job.action.kind === "command" ? <code>{what}</code> : what}
          </div>
          {showSource && !reminder && <Source job={job} tickets={tickets} onOpenTicket={onOpenTicket} />}
          <ChangedBy job={job} tickets={tickets} onOpenTicket={onOpenTicket} />
          {!open && job.state !== "running" && <Result job={job} tickets={tickets} onOpenTicket={onOpenTicket} />}
          {err && <div className="form-error">{err}</div>}
        </div>
        {open && !editing && (
          <div className="mcp-actions job-actions">
            {!reminder && <button className="btn small" disabled={!!busy} onClick={() => act("run", () => api.runJobNow(slug, job.id))}>
              {busy === "run" ? "Starting…" : "Run now"}
            </button>}
            <button className="btn small ghost" disabled={!!busy} onClick={() => setEditing(true)}>Change time</button>
            <button className="btn small ghost danger" disabled={!!busy} onClick={onCancel}>{reminder ? "Cancel reminder" : "Cancel job"}</button>
          </div>
        )}
      </div>
      {editing && open && <ChangeTime slug={slug} job={job} onDone={() => setEditing(false)} onDirty={onDirty} />}
    </div>
  );
}

/** Another board's tickets aren't loaded here: its jobs carry the titles they need. */
const NONE: Ticket[] = [];

/** The Schedules dialog's Upcoming list: one-time jobs of the board shown, or of every board; filter: only one ticket's. */
export function UpcomingJobs({ slug, scope = slug, boards, tick, tickets, filter, onFilter, onOpenTicket, onDirty }: {
  /** The top bar's board, whose tickets these are. */
  slug: string;
  scope?: string;
  boards: BoardName[];
  tick: number;
  tickets: Ticket[];
  filter: string | null;
  onFilter: (ticketId: string | null) => void;
  onOpenTicket: (id: string, board: string) => void;
  /** Whether a new time is typed and not saved. */
  onDirty?: (dirty: boolean) => void;
}) {
  const [showOver, setShowOver] = useState(false);
  const refresh = tick + ":" + useNow();
  const all = scope === ALL_BOARDS;
  const page = async (offset: number, finished: boolean) => all ? api.allJobs(offset, finished)
    : { boards: undefined, ...ownBoard(await api.jobPage(scope, offset, filter, finished), scope), detail: undefined };
  const upcoming = useRoutinePage(scope, refresh, offset => page(offset, false));
  const count = upcoming.page?.finished ?? 0;
  const finished = useRoutinePage(scope, refresh, offset => page(offset, true), showOver && count > 0);
  const open = upcoming.page?.rows;
  const filterTicket = filter ? tickets.find((t) => t.id === filter) : undefined;
  /** The job "Cancel job" asks about. Kept here: its row goes when the job starts meanwhile, the window and its answer stay. */
  const [cancel, setCancel] = useState<(Job & { board: string }) | null>(null);
  const drafts = useRef(new Set<string>());
  const draft = (key: string, dirty: boolean) => {
    if (dirty) drafts.current.add(key);
    else drafts.current.delete(key);
    onDirty?.(drafts.current.size > 0);
  };
  const list = (rows: (Job & { board: string })[]) => byBoard(rows).map(({ board, rows }) => <section key={board} className="mcp-section">
    <h4 className="routine-group"><BoardMark board={boardOf(boards, board)} /></h4>
    {rows.map(j => <JobRow key={itemKey(j)} slug={board} job={j} tickets={board === slug ? tickets : NONE}
      onOpenTicket={id => onOpenTicket(id, board)} showSource={!filter} onDirty={d => draft(itemKey(j), d)} onCancel={() => setCancel(j)} />)}
  </section>);
  return (
    <div className="jobs">
      {filter && (
        <div className="job-filter">
          <span className="small">Scheduled by <b>{filterTicket?.title ?? "a deleted ticket"}</b></span>
          <button className="link-btn small" onClick={() => onFilter(null)}>Show all</button>
        </div>
      )}
      <ListFeedback name="Upcoming" read={upcoming} loaded={!!open} />
      <BoardErrors boards={upcoming.page?.boards} retry={upcoming.retry} />
      {open && list(open)}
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
          {showOver && <div>
            <ListFeedback name="Finished" read={finished} loaded={!!finished.page} />
            {finished.page && list(finished.page.rows)}
            <Pager label="Finished jobs" page={finished.page} move={finished.move} />
          </div>}
        </>
      )}
      {cancel && (
        <ConfirmDialog title={cancel.action.kind === "reminder" ? `Cancel the reminder "${cancel.name}"?` : `Cancel ${cancel.name}?`} cancelLabel="Keep it" confirmLabel={cancel.action.kind === "reminder" ? "Cancel reminder" : "Cancel job"} busyLabel="Cancelling…" onCancel={() => setCancel(null)}
          onConfirm={async () => { await api.cancelJob(cancel.board, cancel.id); setCancel(null); }}>
          <p>{cancel.action.kind === "reminder" ? "You won't be reminded." : "It won't run."} You can't bring it back.</p>
        </ConfirmDialog>
      )}
    </div>
  );
}

/** "5 scheduled" with a clock on the ticket that scheduled them (card and drawer); the next one is in the tooltip. */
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
      {/* On a phone's ticket header only the clock and the count show. */}
      <ClockIcon size={12} aria-hidden /> {chip.label.replace(/ .*/, "")}<span className="job-chip-word">{chip.label.replace(/^\S+/, "")}</span>
    </button>
  );
}
