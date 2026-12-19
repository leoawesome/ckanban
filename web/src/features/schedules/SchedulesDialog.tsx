import { ScheduleRoutines } from "../team/BotRoutines";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  api, type CronPreview, type Job, type ScheduleTrigger, type Outcome, type Profile, type Schedule, type ScheduleHistoryItem, type ScheduleInput, type Status,
  type Ticket, type TicketMode,
} from "../../lib/api";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { UpcomingJobs } from "./Jobs";
import { DescriptionEditor } from "../ticket/DescriptionEditor";
import { FeaturePicker } from "../board/FeaturePicker";
import { Modal } from "../../components/Modal";
import { MenuSheet } from "../../components/MenuSheet";
import { ClockIcon, MoreIcon, PlusIcon, SparkIcon } from "../../components/icons";
import { PhoneBar } from "./AutomationsDialog";
import { EmptyState, FormError, LoadState } from "../../components/formParts";
import { useDiscardAsk } from "../../hooks/useDiscardAsk";
import { useBackEntry } from "../../app/backEntry";
import { ModeToggle } from "../../components/ModeToggle";
import { TagChip, TagEditor } from "../board/Tags";
import { boardTags } from "../board/tagText";
import { scheduleGroup, type ScheduleGroup } from "./scheduleGroups";
import { timeAgo, timeUntil } from "../../lib/time";
import { useNow } from "../../hooks/useNow";
import { usePhone } from "../../hooks/usePhone";
import { planOf, planPct } from "../../lib/plan";
import { modelWarning, usedVersion } from "../../lib/models";
import { ModelWarningBanner, ModelWarningChip } from "../ticket/ModelWarning";
import { allowedText, boardAllowed, BrowserChoice, choiceDraft, choicePicks, choiceProblem, ownPicks, picksText, realPicks, useBrowsers } from "../browsers/BrowserChoice";
import type { BrowserPick, BrowsersState } from "../../lib/api";
import { TicketText } from "../../components/TicketText";
import { Select } from "../../components/Select";
import { useTeammates } from "../../hooks/useTeammates";
import { botNames } from "../../hooks/botNames";
import { TeammateAvatar } from "../team/Team";
import { useTeammateGallery } from "../team/useTeammateGallery";
import { clockTime } from "../usage/limitText";
import {
  teammateRuns, whoInput, whoLine, whoOf, whoProblem, whoWarning,
  type ScheduleWho, type TeammateOption,
} from "./scheduleRunsOn";
import type { RunsOnAi } from "../team/runsOn";

export const CRON_PRESETS: { label: string; cron: string }[] = [
  { label: "Hourly", cron: "0 * * * *" },
  { label: "Daily 09:00", cron: "0 9 * * *" },
  { label: "Weekdays 09:00", cron: "0 9 * * 1-5" },
  { label: "Weekly Mon 09:00", cron: "0 9 * * 1" },
];

const FIELD_LABEL: Record<string, string> = {
  name: "name", title: "ticket title", body: "prompt", mode: "mode", cron: "timing", enabled: "on/off", skipIfRunning: "skip setting", tags: "tags",
  quiet: "quiet setting", model: "model", partOf: "where runs go", browsers: "browsers",
  teammate: "teammate", provider: "AI", effort: "effort",
};

/** Who can run a schedule: the board's AIs (with models and efforts), its teammates; each null
 *  while loading (or when its fetch failed: lines then name models by id and the sheet says it is loading). */
interface WhoData {
  bots: { value: string; label: string }[];
  ais: RunsOnAi[] | null;
  teammates: TeammateOption[] | null;
  handle: (id: string) => string;
  problem?: string | null;
  starter?: string;
}

function useWhoData(slug: string): WhoData {
  const gallery = useTeammateGallery(slug);
  const { mates, error } = useTeammates(slug);
  const teammates = mates?.teammates.map(m => ({
    name: m.name, provider: m.runsOn.ai, model: m.runsOn.model, effort: m.runsOn.effort,
    about: m.why || m.runsOn.aiName,
  })) ?? null;
  return { bots: mates?.teammates.flatMap(m => m.botId ? [{ value: m.botId, label: m.label }] : []) ?? [], ais: gallery?.ais ?? null, teammates, handle: botNames(mates), problem: error || mates?.defaultProblem,
    starter: mates?.teammates.find(m => m.isDefault)?.name };
}

function ownerLine(w: ScheduleWho, data: WhoData) {
  const line = whoLine(w, data.ais, data.teammates);
  return w.teammate ? line.replace(w.teammate, data.handle(w.teammate)) : line;
}

/** The face of who runs a schedule: the teammate with its AI's badge, or the AI's own. */
function WhoFace({ who, teammates, size = 20 }: { who: ScheduleWho; teammates: TeammateOption[] | null; size?: number }) {
  if (!who.teammate) return <TeammateAvatar name={who.provider} size={size} />;
  const t = teammates?.find((x) => x.name === who.teammate);
  return <TeammateAvatar name={who.teammate} ai={t ? teammateRuns(t).provider : null} size={size} />;
}

/** Finished schedules shown before "Show N more". */
const FINISHED_SHOWN = 3;


/** Local day key (YYYY-MM-DD), as the server counts quiet checks. */
const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

const ACTION_LABEL = { created: "Created", updated: "Edited", paused: "Paused", resumed: "Resumed" } as const;

const TRIGGER_LABEL: Record<ScheduleTrigger, string> = {
  schedule: "on schedule", missed: "missed run, caught up", manual: "run now",
};

export function when(iso: string): string {
  return new Date(iso).toLocaleString([], { weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function ticketBadge(t: { status: Status; outcome: Outcome; running?: boolean }) {
  if (t.status === "in_progress" || t.running) return <span className="badge running"><span className="spinner" /> Running</span>;
  if (t.status === "ready") return <span className="badge stopped">Queued</span>;
  switch (t.outcome) {
    case "failed": return <span className="badge failed">Failed</span>;
    case "blocked": return <span className="badge blocked">Blocked</span>;
    case "needs_input": return <span className="badge blocked">Needs your input</span>;
    case "stopped": return <span className="badge stopped">Stopped</span>;
  }
  if (t.status === "done") return <span className="badge ok">Done</span>;
  if (t.status === "review") return <span className="badge ok">Ready for review</span>;
  return <span className="badge stopped">{t.status}</span>;
}

type ListRead = { failed: boolean; retrying: boolean; retry: () => void };

function ListFeedback({ name, read, loaded }: { name: string; read: ListRead; loaded: boolean }) {
  const retry = () => {
    if (read.retrying) return;
    document.getElementById(`schedule-${name}`)?.focus();
    read.retry();
  };
  if (!read.failed && !read.retrying) {
    return loaded ? null : <LoadState onRetry={retry} rows={2} className="sched-loading" />;
  }
  return (
    <div className="load-banner err">
      <span role="status">{read.retrying ? `Retrying ${name}…${loaded ? " Results may be out of date." : ""}` :
        loaded ? `Couldn't refresh ${name}. Results may be out of date.` : `Couldn't load ${name}.`}</span>
      <button type="button" className="btn small" aria-label={`Retry ${name}`} aria-disabled={read.retrying}
        onClick={retry}>Retry</button>
    </div>
  );
}

/**
 * Upcoming one-time jobs (jobFilter: only those one ticket scheduled), then the board's recurring ticket templates:
 * each cron tick creates a ticket that runs right away.
 */
export function SchedulesDialog({ routineBot, profile, schedules, jobs, jobRead, scheduleRead, jobFilter, onJobFilter, tickets, onOpenTicket, onClose }: {
  routineBot?: string;
  profile: Profile;
  schedules: Schedule[] | null;
  jobs: Job[] | null;
  jobRead: ListRead;
  scheduleRead: ListRead;
  jobFilter: string | null;
  onJobFilter: (ticketId: string | null) => void;
  tickets: Ticket[];
  onOpenTicket: (id: string) => void;
  onClose: () => void;
}) {
  const [form, setForm] = useState<{ slug: string; target: Schedule | "new" } | null>(null);
  const editing = form?.slug === profile.slug ? form.target : null;
  if (form && !editing) setForm(null);
  const [historyOf, setHistoryOf] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<Schedule | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  /** Phone: the schedule whose "…" menu (History, Edit, Delete) is open. */
  const [menuOf, setMenuOf] = useState<Schedule | null>(null);
  /** The finished schedules "Delete all N" asks about. */
  const [confirmAll, setConfirmAll] = useState<Schedule[] | null>(null);
  const [showAllFinished, setShowAllFinished] = useState(false);
  const phone = usePhone();
  const browserState = useBrowsers();
  const whoData = useWhoData(profile.slug);
  useNow();
  /** The open form has unsaved edits: closing it or the window asks first. */
  const [formDirty, setFormDirty] = useState(false);
  const ask = useDiscardAsk(!!editing && formDirty);
  const closeForm = () => ask.leave(() => { setForm(null); setFormDirty(false); });
  const openForm = (s: Schedule | "new") => { setFormDirty(false); setForm({ slug: profile.slug, target: s }); };
  // Phone: Back from the form's own screen goes to the list first.
  useBackEntry(phone && !!editing, closeForm);

  const act = async (key: string, fn: () => Promise<unknown>) => {
    setBusy(key);
    setErr(null);
    setNote(null);
    try {
      await fn();
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setBusy(null);
    }
  };

  const setUpCheckins = () => act("checkin", async () => {
    const t = await api.checkinSetup(profile.slug);
    onOpenTicket(t.id);
  });

  const runNow = (s: Schedule) => act(`run:${s.id}`, async () => {
    const { entry } = await api.runSchedule(profile.slug, s.id);
    if (entry.kind === "skipped") setNote(`${s.name}: skipped, the previous one isn't finished.`);
    else if (entry.kind === "error") setErr(`${s.name}: ${entry.message}`);
    else setNote(`${s.name}: ticket created and started.`);
  });

  const toggle = (s: Schedule) => act(`toggle:${s.id}`, () => api.updateSchedule(profile.slug, s.id, { enabled: !s.enabled }));

  /** The coloured line under the name: when it runs next, who paused it, or when it ran. */
  const stateLine = (s: Schedule, g: ScheduleGroup) => {
    if (g === "finished") return s.lastFiredAt ? <>Ran {when(s.lastFiredAt)}</> : <>Finished</>;
    if (g === "on") return s.nextRunAt ? <>Next run {when(s.nextRunAt)} ({timeUntil(s.nextRunAt)})</> : <>On, no next run found</>;
    if (!s.pausedAt) return <>Paused: won't run until you turn it on</>;
    const by = s.pausedBy;
    return (
      <>
        Paused {timeAgo(s.pausedAt)}
        {by === "user" && " by you"}
        {by && by !== "user" && by.board && <> by a teammate in {by.title ?? by.ticketId} on board {by.board}</>}
        {by && by !== "user" && !by.board && (by.title
          ? <> by a teammate in <button type="button" className="link-btn sched-by" onClick={() => onOpenTicket(by.ticketId)}>{by.title}</button></>
          : " by a teammate in a ticket that was deleted")}
      </>
    );
  };

  /** Everything else, as one muted line of plain text. */
  const metaLine = (s: Schedule, g: ScheduleGroup) => {
    const parts: string[] = [s.summary];
    if (g !== "finished") {
      parts.push(s.mode === "auto" ? "Just do it" : "Interview first");
      if (s.partOf) parts.push(s.partOfTitle ? `in ${s.partOfTitle}` : "feature gone, so each run gets its own card");
      const picked = browserState && picksText(realPicks(s.browsers), browserState);
      if (picked) parts.push(`uses ${picked}`);
      if (s.lastFiredAt) parts.push(`last ${s.quiet ? "check" : "ticket"} ${timeAgo(s.lastFiredAt)}`);
      // The version the newest run really used, marked in the first days after Claude switched to it.
      const used = usedVersion(s.lastModel);
      if (used) parts.push(`last run used ${used.label}${used.isNew ? " (new version)" : ""}`);
    }
    // Plan % of the 5-hour window over the last 7 days (an estimate at the recent rate); hidden until the board knows it.
    const used7d = planOf(s.spend7dPlan, "fiveHour");
    if (s.spend7dUsd && used7d !== null) parts.push(`about ${planPct(used7d)} of a 5-hour window, last 7 days`);
    if (s.quiet && g !== "finished") parts.push(`quiet checks today: ${s.quietPerDay?.find((d) => d.day === today())?.count ?? 0}`);
    return parts.join(" · ");
  };

  const row = (s: Schedule) => {
    const g = scheduleGroup(s);
    const done = g === "finished";
    const warn = done ? null : modelWarning(s.model, s.modelGone);
    return (
      <div key={s.id} className={`sched-item sched-${g}`}>
        <div className="mcp-row sched-row">
          <span className={`sched-dot ${g}`} aria-hidden="true" />
          <div className="mcp-main">
            <div className="mcp-name">
              <span>{s.name}</span>
              {s.active && <span className="badge running"><span className="spinner" /> Running</span>}
              <ModelWarningChip warning={warn} />
              {s.tags?.map((t) => <TagChip key={t} name={t} />)}
            </div>
            <div className={`sched-state ${g}`}>{stateLine(s, g)}</div>
            <div className="muted small sched-meta">
              {!done && <><span className="sched-who"><WhoFace who={whoOf(s)} teammates={whoData.teammates} />{ownerLine(whoOf(s), whoData)}</span> · </>}
              {metaLine(s, g)}
            </div>
            {!done && s.teammateGone && <div className="mcp-msg" role="status">{whoWarning({ ...whoOf(s), teammate: s.teammate && whoData.handle(s.teammate) || null }, whoData.ais, { teammateGone: true, clock: clockTime })}</div>}
            {s.lastError && <div className="mcp-msg">Last run failed to start: {s.lastError}</div>}
            <ModelWarningBanner warning={warn} onSwitch={(model) => act(`model:${s.id}`, () => api.updateSchedule(profile.slug, s.id, { model }))} />
          </div>
          {!done && (
            <label className="sched-switch" title={s.enabled ? "On: click to pause" : "Paused: click to turn on"}>
              <input type="checkbox" role="switch" className="switch" checked={s.enabled} aria-checked={s.enabled}
                aria-label={`${s.enabled ? "Pause" : "Resume"} ${s.name}`} disabled={busy === `toggle:${s.id}`}
                onChange={() => toggle(s)} />
            </label>
          )}
          <div className="mcp-actions">
            {!done && (
              <button className="btn small" disabled={busy === `run:${s.id}`} onClick={() => runNow(s)}>
                {busy === `run:${s.id}` ? "Starting…" : "Run now"}
              </button>
            )}
            {phone ? (
              <button className="btn small ghost sched-more-btn" aria-label={`More for ${s.name}`} aria-haspopup="menu" onClick={() => setMenuOf(s)}>
                <MoreIcon size={20} />
              </button>
            ) : (
              <>
                <button className={`btn small ghost${historyOf === s.id ? " on" : ""}`} aria-pressed={historyOf === s.id}
                  onClick={() => setHistoryOf((h) => (h === s.id ? null : s.id))}>History</button>
                {!done && <button className="btn small ghost" onClick={() => openForm(s)}>Edit</button>}
                <button className="btn small ghost danger" onClick={() => setConfirm(s)}>Delete</button>
              </>
            )}
          </div>
        </div>
        {historyOf === s.id && <History slug={profile.slug} schedule={s} tickets={tickets} onOpenTicket={onOpenTicket} />}
      </div>
    );
  };

  // On (soonest first), Paused, then Finished (latest run first).
  const groups: Record<ScheduleGroup, Schedule[]> = { on: [], paused: [], finished: [] };
  for (const s of schedules ?? []) groups[scheduleGroup(s)].push(s);
  groups.on.sort((a, b) => (a.nextRunAt ?? "~").localeCompare(b.nextRunAt ?? "~"));
  groups.finished.sort((a, b) => (b.lastFiredAt ?? "").localeCompare(a.lastFiredAt ?? ""));
  const shownFinished = showAllFinished ? groups.finished : groups.finished.slice(0, FINISHED_SHOWN);

  // Editing (or making) one opens its own screen: the form only, with a back arrow on a phone.
  const editingSchedule = editing && editing !== "new" ? schedules?.find((x) => x.id === editing.id) ?? editing : null;
  if (editing) {
    const formTitle = editingSchedule ? `Edit ${editingSchedule.name}` : "New schedule";
    return (
      <Modal title={phone ? formTitle : `${formTitle} · ${profile.name}`} onClose={onClose} wide bare={phone} guard={formDirty} guardKind="changes"
        className={phone ? "auto-modal sched-form-modal" : "sched-form-modal"}>
        {phone && <PhoneBar title={formTitle} onBack={closeForm} />}
        <div className={phone ? "auto-scroll sched-form-scroll" : undefined}>
          <ScheduleForm key={editingSchedule?.id ?? "new"} slug={profile.slug} initial={editingSchedule ?? undefined} knownTags={boardTags(tickets)} tickets={tickets}
            browserState={browserState} boardPicks={ownPicks(profile)} whoData={whoData}
            onDirty={setFormDirty} onCancel={closeForm} onDone={() => setForm(current => current === form ? null : current)} />
        </div>
        {ask.dialog}
      </Modal>
    );
  }

  const newButton = (
    <button className={`btn${phone ? " primary" : " small primary"} icon-label`} onClick={() => openForm("new")}><PlusIcon size={14} aria-hidden /> New schedule</button>
  );

  return (
    <Modal title={`Schedules · ${profile.name}`} onClose={onClose} wide className={phone ? "sched-modal" : undefined}>
      <div className="form mcp">
        {!jobFilter && <ScheduleRoutines slug={profile.slug} bots={whoData.bots} initial={routineBot} />}
        <section className="sched-group">
          <h3 id="schedule-Upcoming" tabIndex={-1} className="sched-heading">Upcoming</h3>
          <span className="muted small">Runs once, at the set time.</span>
          <ListFeedback name="Upcoming" read={jobRead} loaded={!!jobs} />
          {jobs && <UpcomingJobs slug={profile.slug} jobs={jobs} tickets={tickets} filter={jobFilter} onFilter={onJobFilter} onOpenTicket={onOpenTicket} />}
        </section>
        {!jobFilter && <h3 id="schedule-Recurring" tabIndex={-1} className="sched-heading">Recurring</h3>}
        {!jobFilter && <>
        {schedules && schedules.length > 0 && (
          <div className="sched-summary">
            {groups.on.length > 0 && <span className="sched-pill on"><span className="sched-pill-dot" aria-hidden="true" />{groups.on.length} on</span>}
            {groups.paused.length > 0 && <span className="sched-pill paused"><span className="sched-pill-dot" aria-hidden="true" />{groups.paused.length} paused</span>}
            {groups.finished.length > 0 && <span className="sched-pill finished"><span className="sched-pill-dot" aria-hidden="true" />{groups.finished.length} finished</span>}
          </div>
        )}
        <div className="mcp-toolbar">
          <details className="muted small sched-intro">
            <summary>Each time one fires, a new ticket starts on this board.</summary>
            Your teammate starts it right away. Times are this computer's local time; runs happen only while ckanban is running (one missed
            run is caught up on start).
          </details>
          <div className="spacer" />
          <button className="btn small icon-label" disabled={busy === "checkin"} onClick={setUpCheckins}
            title="Your teammate checks every work hour what needs you and tells you only then. Set it up in a short chat.">
            <SparkIcon size={14} aria-hidden /> {busy === "checkin" ? "Opening…" : "Proactive check-ins"}
          </button>
          {!phone && schedules && schedules.length > 0 && newButton}
        </div>
        <FormError>{err}</FormError>
        {note && <div className="muted small" role="status">{note}</div>}
        <ListFeedback name="Recurring" read={scheduleRead} loaded={!!schedules} />
        {schedules && !schedules.length && (
          <EmptyState icon={<ClockIcon size={20} />} title="No recurring schedules yet" actions={!phone && newButton}>
            Each one starts a ticket on a timer. For example: a nightly dependency audit, a weekly changelog draft, or a daily "fix failing CI".
          </EmptyState>
        )}
        {schedules && schedules.length > 0 && (
          <div className="mcp-section sched-sections">
            {groups.on.length > 0 && (
              <section aria-labelledby="sched-on">
                <h4 id="sched-on" className="sched-sec-head">On <span className="sched-sec-n">{groups.on.length}</span></h4>
                {groups.on.map(row)}
              </section>
            )}
            {groups.paused.length > 0 && (
              <section aria-labelledby="sched-paused">
                <h4 id="sched-paused" className="sched-sec-head">Paused <span className="sched-sec-n">{groups.paused.length}</span></h4>
                {groups.paused.map(row)}
              </section>
            )}
            {groups.finished.length > 0 && (
              <section aria-labelledby="sched-finished">
                <h4 id="sched-finished" className="sched-sec-head">
                  Finished <span className="sched-sec-n">{groups.finished.length}</span>
                  <button type="button" className="btn small ghost danger sched-del-all" onClick={() => setConfirmAll(groups.finished)}>
                    Delete all {groups.finished.length}
                  </button>
                </h4>
                <div className="muted small sched-hint">Set for one date. They already ran and would only run again next year.</div>
                {shownFinished.map(row)}
                {groups.finished.length > shownFinished.length && (
                  <button type="button" className="link-btn sched-more-done" onClick={() => setShowAllFinished(true)}>
                    Show {groups.finished.length - shownFinished.length} more
                  </button>
                )}
              </section>
            )}
          </div>
        )}
        </>}
      </div>
      {phone && !jobFilter && <div className="sched-phone-foot">{newButton}</div>}
      {menuOf && (
        <MenuSheet onClose={() => setMenuOf(null)}>
          <div className="auto-menu" role="menu" aria-label={menuOf.name}>
            <button type="button" role="menuitem" className="menu-item" onClick={() => { setHistoryOf((h) => (h === menuOf.id ? null : menuOf.id)); setMenuOf(null); }}>
              <span className="menu-label">{historyOf === menuOf.id ? "Hide history" : "History"}</span>
            </button>
            {scheduleGroup(menuOf) !== "finished" && (
              <button type="button" role="menuitem" className="menu-item" onClick={() => { openForm(menuOf); setMenuOf(null); }}>
                <span className="menu-label">Edit</span>
              </button>
            )}
            <button type="button" role="menuitem" className="menu-item danger" onClick={() => { setConfirm(menuOf); setMenuOf(null); }}>
              <span className="menu-label">Delete</span>
            </button>
          </div>
        </MenuSheet>
      )}
      {confirm && (
        <ConfirmDialog
          title={`Delete ${confirm.name}?`}
          confirmLabel="Delete"
          busyLabel="Deleting…"
          onCancel={() => setConfirm(null)}
          onConfirm={async () => {
            await api.deleteSchedule(profile.slug, confirm.id);
            if (historyOf === confirm.id) setHistoryOf(null);
            setConfirm(null);
          }}
        >
          <p>No more tickets will be created from it. Tickets it already created stay on the board.</p>
        </ConfirmDialog>
      )}
      {confirmAll && (
        <ConfirmDialog
          title={`Delete ${confirmAll.length} finished schedule${confirmAll.length === 1 ? "" : "s"}?`}
          confirmLabel={`Delete all ${confirmAll.length}`}
          busyLabel="Deleting…"
          onCancel={() => setConfirmAll(null)}
          onConfirm={async () => {
            for (const s of confirmAll) {
              await api.deleteSchedule(profile.slug, s.id);
              if (historyOf === s.id) setHistoryOf(null);
            }
            setConfirmAll(null);
          }}
        >
          <p>They already ran on their one date. Tickets they created stay on the board.</p>
          <ul className="sched-del-list">{confirmAll.map((s) => <li key={s.id}>{s.name}</li>)}</ul>
        </ConfirmDialog>
      )}
    </Modal>
  );
}

function History({ slug, schedule, tickets, onOpenTicket }: {
  slug: string;
  schedule: Schedule;
  tickets: Ticket[];
  onOpenTicket: (id: string) => void;
}) {
  const [items, setItems] = useState<ScheduleHistoryItem[] | null>(null);
  const [err, setErr] = useState<string | null>(null);

  // Refetch whenever the schedule fires or changes (its updatedAt / lastFiredAt / lastError move).
  useEffect(() => {
    api.scheduleHistory(slug, schedule.id).then(setItems).catch((e) => setErr(e.message));
  }, [slug, schedule.id, schedule.lastFiredAt, schedule.lastError, schedule.updatedAt]);

  const load = () => {
    setErr(null);
    setItems(null);
    api.scheduleHistory(slug, schedule.id).then(setItems).catch((e) => setErr(e.message));
  };
  if (err || !items) return <LoadState error={err} onRetry={load} rows={2} className="sched-history" />;
  if (!items.length) return <div className="muted small sched-history">Not run yet.</div>;
  return (
    <div className="sched-history">
      {items.map((e, i) => {
        // Live status from the board when the ticket is loaded there.
        const live = e.ticket ? tickets.find((t) => t.id === e.ticket!.id) : undefined;
        const t = live ? { ...e.ticket!, status: live.status, outcome: live.outcome, running: live.running } : e.ticket;
        return (
          <div key={i} className="sched-entry">
            <span className="sched-at" title={new Date(e.at).toLocaleString()}>{when(e.at)}</span>
            {(e.kind === "fired" || e.kind === "skipped" || e.kind === "error") && <span className="muted small">{TRIGGER_LABEL[e.trigger]}</span>}
            {e.kind === "quiet" && (
              <>
                <span className="badge stopped">Checked, nothing new</span>
                <span className="muted small" title={e.summary}>{e.summary}</span>
              </>
            )}
            {e.kind === "edited" && (
              <span className="sched-edit">
                <span className="badge stopped">{ACTION_LABEL[e.action]}{e.action === "updated" && e.fields.length ? `: ${e.fields.map((f) => FIELD_LABEL[f] ?? f).join(", ")}` : ""}</span>
                <span className="muted small">by</span>
                {e.by === "user"
                  ? <span className="muted small">you</span>
                  : e.by.board
                  ? <span className="muted small">A teammate in {t?.title ?? e.by.ticketId} on board {e.by.board}</span>
                  : t
                  ? <button className="link-btn sched-ticket" onClick={() => onOpenTicket(t.id)} title={`A teammate in ${t.title}`}>A teammate in {t.title}</button>
                  : <span className="muted small">A teammate in {e.by.ticketId} (deleted)</span>}
                {e.previous && Object.keys(e.previous).length > 0 && (
                  <details className="sched-prev">
                    <summary className="link-btn small">Previous</summary>
                    {Object.entries(e.previous).map(([k, v]) => (
                      <div key={k}><span className="muted small">{FIELD_LABEL[k] ?? k}</span><pre><TicketText noTitle text={v} /></pre></div>
                    ))}
                  </details>
                )}
              </span>
            )}
            {e.kind === "error" && <span className="mcp-msg">Could not create the ticket: {e.message}</span>}
            {e.kind === "skipped" && <span className="badge stopped">Skipped (previous not finished)</span>}
            {e.kind === "fired" && (t
              ? <>
                  <button className="link-btn sched-ticket" onClick={() => onOpenTicket(t.id)} title={t.title}>{t.title}</button>
                  {ticketBadge(t)}
                </>
              : <span className="muted small">ticket deleted</span>)}
            {e.kind === "fired" && e.note && <span className="muted small">{e.note}</span>}
          </div>
        );
      })}
    </div>
  );
}

function ScheduleForm({ slug, initial, knownTags, tickets, browserState, boardPicks, whoData, onDone, onCancel, onDirty }: {
  slug: string; initial?: Schedule; knownTags: { name: string; count: number }[]; tickets: Ticket[]; onDone: () => void;
  whoData: WhoData;
  /** The Chromes and board browsers to pick from (null: still loading); `boardPicks`: the board's own choice. */
  browserState: BrowsersState | null; boardPicks: BrowserPick[] | null;
  /** Cancel (asks first when there are unsaved edits). */
  onCancel: () => void;
  onDirty: (dirty: boolean) => void;
}) {
  const ids = useId();
  const [name, setName] = useState(initial?.name ?? "");
  const [title, setTitle] = useState(initial?.title ?? "");
  const [body, setBody] = useState(initial?.body ?? "");
  const bodyRef = useRef<HTMLTextAreaElement>(null);
  const [mode, setMode] = useState<TicketMode>(initial?.mode ?? "auto");
  const [cron, setCron] = useState(initial?.cron ?? CRON_PRESETS[1].cron);
  const [custom, setCustom] = useState(() => !!initial && !CRON_PRESETS.some((p) => p.cron === initial.cron));
  const [skipIfRunning, setSkipIfRunning] = useState(initial?.skipIfRunning ?? true);
  const [tags, setTags] = useState<string[]>(initial?.tags ?? []);
  const [quiet, setQuiet] = useState(initial?.quiet ?? false);
  /** Who runs it: a teammate, or an AI with its model, effort. */
  const [picked, setPicked] = useState<string | null>(null);
  const selected = picked ?? (initial ? null : whoData.starter);
  const [modelEdit, setModelEdit] = useState<string>();
  const who = selected ? whoOf({ teammate: selected }) : whoOf(initial);
  if (!selected && modelEdit) who.model = modelEdit;
  const model = who.teammate ? "" : who.provider === "claude" ? who.model ?? "" : "";
  const [partOf, setPartOf] = useState(initial?.partOf ?? "");
  /** Its own browser pick (copied onto every ticket it creates, only from the board's browsers), or the board's (or feature's) choice. */
  const [browsers, setBrowsers] = useState(() => choiceDraft(initial?.browsers, true));
  const timingRef = useRef<HTMLInputElement>(null);
  const saving = useRef(false);
  const expr = cron.trim();
  const [attempt, setAttempt] = useState(0);
  // Even returning to the same expression after an edit needs a fresh result.
  const request = useMemo(() => ({ expr, attempt }), [expr, attempt]);
  const [result, setResult] = useState<{ request: typeof request; preview: CronPreview | null }>();
  const current = result?.request === request ? result : undefined;
  const preview = current?.preview;
  const failed = preview === null;
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** The timing field was left once: only then does its error show (not while typing). */
  const [cronTouched, setCronTouched] = useState(false);
  const formNow = JSON.stringify([name, title, body, mode, cron, skipIfRunning, tags, quiet, picked, modelEdit, partOf, browsers]);
  const [formOpened] = useState(formNow);
  // Once sent, leaving the form cannot discard the request. Restore the guard on failure.
  useEffect(() => { onDirty(!busy && formNow !== formOpened); }, [busy, formNow]);
  const saveStatus = useRef<HTMLSpanElement>(null);
  useEffect(() => { if (busy) saveStatus.current?.focus(); }, [busy]);

  useEffect(() => {
    if (!request.expr) return;
    let live = true;
    const timer = setTimeout(() => {
      api.cronPreview(request.expr).then(
        preview => { if (live) setResult({ request, preview }); },
        () => { if (live) setResult({ request, preview: null }); },
      );
    }, 200);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [request]);

  const preset = custom ? null : CRON_PRESETS.find((p) => p.cron === cron.trim()) ?? null;
  const cronBad = !expr || preview?.valid === false;
  const showCronError = cronBad && (cronTouched || !!preset);
  const browserProblem = browserState ? choiceProblem(browsers, boardAllowed(browserState, boardPicks), browserState) : null;
  const blocker = !name.trim() ? "Give it a name to save." : !title.trim() ? "Add the ticket title to save."
    : cronBad ? "Fix the timing to save."
    : failed ? "Retry the timing check to save."
    : !preview?.valid ? "Checking timing…"
    : browserProblem ? `Browsers: ${browserProblem}`
    : !initial && !who.teammate ? whoData.problem || "Choose a bot for this schedule."
    : selected && !whoData.teammates?.some(t => t.name === selected) ? "Choose an available bot."
    : initial && !selected && !modelEdit ? null
    : whoProblem(who, whoData.ais) ? `Runs on: ${whoProblem(who, whoData.ais)}` : null;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving.current) return;
    if (blocker) { setCronTouched(true); return; }
    const input: ScheduleInput = { name: name.trim(), title: title.trim(), body, mode, cron: expr, skipIfRunning, tags, quiet, ...(!initial || picked ? whoInput(who) : { model: modelEdit }), partOf: partOf || null,
      browsers: browserState ? choicePicks(browsers, browserState) : choicePicks(browsers) };
    saving.current = true;
    setBusy(true);
    setErr(null);
    try {
      if (initial) await api.updateSchedule(slug, initial.id, input);
      else await api.createSchedule(slug, input);
      onDone();
    } catch (e: any) {
      saving.current = false;
      setErr(e.message);
      setBusy(false);
    }
  };

  return (
    <form className="mcp-add" onSubmit={submit}>
      {/* Native controls and custom pickers lock together. Keep the exit outside. */}
      <fieldset disabled={busy} style={{ display: "contents" }} {...(busy && { inert: "" })}>
      <div className="row two">
        <label>
          <span>Name<span className="req" aria-hidden>*</span></span>
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Nightly dependency audit" autoFocus aria-required="true" />
        </label>
        <label>
          <span>Ticket title<span className="req" aria-hidden>*</span></span>
          <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Dependency audit {date}" aria-required="true" aria-describedby={`${ids}-title-help`} />
        </label>
      </div>
      <span id={`${ids}-title-help`} className="muted small field-help-tight"><code>{"{date}"}</code> and <code>{"{time}"}</code> in the title become the run's date and time.</span>
      <label>
        Prompt
        <DescriptionEditor slug={slug} value={body} setValue={setBody} inputRef={bodyRef} rows={5}
          placeholder="What your teammate should do each time: context, steps, what done looks like." />
      </label>
      <div className="field">
        <div className="field-label">When</div>
        <div className="segmented sched-presets" role="radiogroup" aria-label="Schedule preset">
          {CRON_PRESETS.map((p) => (
            <button key={p.cron} disabled={busy} type="button" role="radio" aria-checked={preset?.cron === p.cron} className={preset?.cron === p.cron ? "on" : ""}
              onClick={() => { setCron(p.cron); setCustom(false); }}>
              {p.label}
            </button>
          ))}
          <button type="button" role="radio" aria-checked={!preset} className={!preset ? "on" : ""} onClick={() => setCustom(true)}>Custom</button>
        </div>
        <input ref={timingRef} className="mono" value={cron} onChange={(e) => { setCron(e.target.value); setCustom(false); }} onBlur={() => setCronTouched(true)}
          placeholder="min hour day-of-month month day-of-week" aria-label="Timing line" spellCheck={false} autoCapitalize="off" autoCorrect="off"
          aria-invalid={showCronError || undefined} aria-describedby={`${ids}-cron-help`} />
        <span id={`${ids}-cron-help`} role="status" className={failed || showCronError ? "field-error" : "muted small"}>
          {failed ? "Couldn’t check this timing."
            : showCronError ? expr
              ? `This timing line doesn't work: ${preview?.error}. Pick a time above, or type a line like 0 9 * * 1.`
              : "Pick a time above, or type a line like 0 9 * * 1 (Mondays at 09:00)."
            : cronBad ? "Five parts: minute, hour, day of month, month, day of week."
            : preview?.valid ? <>{preview.summary}. Next: {preview.next.map(when).join(" · ")}</>
            : "Checking timing…"}
        </span>
        {failed && <button type="button" className="btn" onClick={() => {
          timingRef.current?.focus();
          setAttempt(n => n + 1);
        }}>Retry</button>}
      </div>
      <div className="field">
        <ModeToggle value={mode} onChange={setMode} />
        <span className="muted small">
          {mode === "auto"
            ? "Your teammate works on its own and reports back when done."
            : "Your teammate asks clarifying questions first; the ticket waits for your answers in the Inbox."}
        </span>
      </div>
      <div className="field">
        <div className="field-label">Tags</div>
        <TagEditor tags={tags} known={knownTags} onChange={setTags} disabled={busy} />
        <span className="muted small">Every ticket this schedule creates gets these tags, so you can filter them on the board.</span>
      </div>
      <label className="check-row">
        <input type="checkbox" checked={quiet} onChange={(e) => setQuiet(e.target.checked)} />
        Quiet when nothing needs me: a run that finds nothing leaves no ticket, only a line in History
      </label>
      <div className="field">
        <span className="field-label">Runs on</span>
        <Select ariaLabel="Runs on" value={who.teammate ?? ""} onChange={id => setPicked(id === initial?.teammate ? null : id)}
          options={[
            ...(!whoData.teammates?.some(t => t.name === who.teammate)
              ? [{ value: who.teammate ?? "", label: initial ? ownerLine(who, whoData) : "Choose a bot", disabled: true }] : []),
            ...(whoData.teammates ?? []).map(t => ({ value: t.name, label: `@${whoData.handle(t.name)}`, hint: t.about })),
          ]} />
        <span className="muted small">{who.teammate ? ownerLine(who, whoData) : initial ? "Keeps this schedule’s saved settings." : whoData.problem || "Choose a bot in Team."}</span>
      </div>
      <ModelWarningBanner warning={modelWarning(model, initial?.model === model ? initial?.modelGone : null)} onSwitch={async (m) => setModelEdit(m)} />
      <label>
        Where each run goes
        <FeaturePicker tickets={tickets} value={partOf} onChange={setPartOf} maker="schedule" />
      </label>
      {partOf && (
        <span className="muted small field-help-tight">
          Each run shows in that feature's Tasks tab instead of on the board. It tells the feature's main chat only when it needs you, is blocked, failed or hit the usage limit. If the main ticket is in Done, each run moves it back to Review so you see that something ran.
        </span>
      )}
      {browserState && (browserState.boardBrowsers.length > 0 || !!initial?.browsers?.length) && (() => {
        const board = allowedText(browserState, boardPicks);
        const follow = partOf ? `The feature's choice, else the board's (${board})` : `Board's choice (${board})`;
        return (
          <div className="field">
            <div className="field-label" id={`${ids}-browsers`}>Browsers</div>
            <div className="sched-browsers" aria-labelledby={`${ids}-browsers`} role="group">
              <BrowserChoice state={browserState} draft={browsers} onChange={setBrowsers} follow={follow} allowed={boardAllowed(browserState, boardPicks)} />
            </div>
            <span className="muted small">Every ticket this schedule creates gets this choice as its own.</span>
          </div>
        );
      })()}
      <label className="check-row">
        <input type="checkbox" checked={skipIfRunning} onChange={(e) => setSkipIfRunning(e.target.checked)} />
        Skip a run while the previous one is still queued or running, or rests at a usage limit
      </label>
      </fieldset>
      <FormError>{err}</FormError>
      <div className="form-actions">
        {busy && <span ref={saveStatus} tabIndex={-1} role="status" className="why-off sched-why">Saving continues if you close this form.</span>}
        {blocker && !busy && <span className="why-off sched-why">{blocker}</span>}
        <button type="button" className="btn ghost" onClick={onCancel}>{busy ? "Close" : "Cancel"}</button>
        <button type="submit" className="btn primary" disabled={busy || !!blocker} title={blocker ?? undefined}>
          {busy ? "Saving…" : initial ? "Save" : "Create schedule"}
        </button>
      </div>
    </form>
  );
}
