import { ScheduleRoutines } from "../team/BotRoutines";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  api, type CronPreview, type ScheduleTrigger, type Outcome, type Profile, type Schedule, type ScheduleHistoryItem, type ScheduleInput, type Status,
  type Ticket, type TicketMode,
} from "../../lib/api";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { UpcomingJobs } from "./Jobs";
import { DescriptionEditor } from "../ticket/DescriptionEditor";
import { FeaturePicker } from "../board/FeaturePicker";
import { Modal } from "../../components/Modal";
import { ListFeedback, Pager, useRoutinePage, useRoutineEntry, RoutinePage, RoutineItem, RoutineDetail } from "./RoutinePage";
import { ClockIcon, PlusIcon, SparkIcon } from "../../components/icons";
import { PhoneBar } from "./AutomationsDialog";
import { EmptyState, FormError, LoadState } from "../../components/formParts";
import { useDiscardAsk } from "../../hooks/useDiscardAsk";
import { afterPendingBack, useBackEntry } from "../../app/backEntry";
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

/**
 * Upcoming one-time jobs (jobFilter: only those one ticket scheduled), then the board's recurring ticket templates:
 * each cron tick creates a ticket that runs right away.
 */
export function SchedulesDialog({ onEnter, routineBot, profile, scheduleTick, jobTick, jobFilter, onJobFilter, tickets, onOpenTicket, onClose }: {
  routineBot?: string;
  profile: Profile;
  onEnter?: () => void;
  scheduleTick: number;
  jobTick: number;
  jobFilter: string | null;
  onJobFilter: (ticketId: string | null) => void;
  tickets: Ticket[];
  onOpenTicket: (id: string) => void;
  onClose: () => void;
}) {
  const [form, setForm] = useState<{ slug: string; target: Schedule | "new" } | null>(null);
  const editing = form?.slug === profile.slug ? form.target : null;
  if (form && !editing) setForm(null);
  const initial = jobFilter ? "jobs" : routineBot ? "routines" : null;
  const [pick, setPick] = useState<string | null>(initial);
  useEffect(() => { if (initial) setPick(initial); }, [initial]);
  const [confirm, setConfirm] = useState<Schedule | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  /** The finished schedules "Delete all N" asks about. */
  const [confirmAll, setConfirmAll] = useState<{ count: number; batch: string } | null>(null);
  useRoutineEntry(profile.slug, jobFilter ?? routineBot, onEnter);
  const phone = usePhone();
  useBackEntry(phone && !!pick, () => { setPick(null); onJobFilter(null); }, { keep: true });
  const browserState = useBrowsers();
  const whoData = useWhoData(profile.slug);
  useNow();
  const listOnly = (phone && !pick) || pick === "jobs" || pick === "routines";
  const recurring = useRef<HTMLHeadingElement>(null);
  const removed = useRef<Schedule | null>(null);
  const confirmation = useRef<HTMLParagraphElement>(null);
  const [announcement, setAnnouncement] = useState("");
  const scheduleRead = useRoutinePage(profile.slug + ":" + pick + ":" + listOnly, scheduleTick,
    offset => api.schedulePage(profile.slug, offset, listOnly ? undefined : pick ?? undefined, listOnly));
  const page = scheduleRead.page;
  const schedules = page?.rows;
  // Return focus once, after the confirm dialog restores its opener. A later
  // page refresh must never pull focus back from another control.
  useEffect(() => {
    if (!confirm && removed.current) recurring.current?.focus();
  }, [confirm]);
  useEffect(() => {
    const deleted = removed.current;
    if (!deleted) return;
    if (pick || confirm) { removed.current = null; return; }
    if (!page || !scheduleRead.current || page.rows.some(s => s.id === deleted.id)) return;
    removed.current = null;
    const position = page.total ? `Showing ${page.offset + 1} to ${page.offset + page.rows.length} of ${page.total}.` : "No recurring schedules left.";
    setAnnouncement(`Deleted ${deleted.name}. ${position}`);
  }, [confirm, pick, page, scheduleRead.current]);
  const finished = useRoutinePage(profile.slug, confirmAll,
    offset => api.finishedSchedules(profile.slug, offset), !!confirmAll);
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

  const setup = (s: Schedule) => {
    const g = scheduleGroup(s);
    const done = g === "finished";
    const warn = done ? null : modelWarning(s.model, s.modelGone);
    return (
      <div>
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
            <ModelWarningBanner warning={warn} onSwitch={(model) => act(`model:${s.id}`, () => api.updateSchedule(profile.slug, s.id, { model }))} />
            <p>{s.cron}</p>
            <h3>{s.title}</h3>
            <TicketText noTitle text={s.body} />
      </div>
    );
  };

  // On (soonest first), Paused, then Finished (latest run first).
  const groups: Record<ScheduleGroup, NonNullable<typeof schedules>> = { on: [], paused: [], finished: [] };
  for (const s of schedules ?? []) groups[scheduleGroup(s)].push(s);
  const selected = page?.detail;
  const special = pick === "jobs" || pick === "routines";
  const active = special || !scheduleRead.current ? pick : selected?.id;
  useEffect(() => {
    if (pick && !special && scheduleRead.current && selected?.id !== pick) setPick(null);
  }, [pick, special, scheduleRead.current, selected?.id]);
  const back = () => { setPick(null); onJobFilter(null); };
  const state = (s: NonNullable<typeof schedules>[number]) => scheduleGroup(s) === "finished" ? "Finished" : s.active ? "Running" :
    s.lastError ? "Needs attention" : s.enabled ? "Active" : "Paused";

  // Editing (or making) one opens its own screen: the form only, with a back arrow on a phone.
  const editingSchedule = editing && editing !== "new" ? selected?.id === editing.id ? selected : editing : null;
  if (editing) {
    const formTitle = editingSchedule ? `Edit ${editingSchedule.name}` : "New schedule";
    return (
      <Modal title={phone ? formTitle : `${formTitle} · ${profile.name}`} onClose={() => { setForm(null); setFormDirty(false); }} wide bare={phone} guard={formDirty} guardKind="changes"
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

  const list = <>
    <RoutineItem title="One-time jobs" subtitle="Upcoming and past jobs" selected={active === "jobs"} onClick={() => setPick("jobs")} />
    <RoutineItem title="Routines" subtitle="Work by teammate" selected={active === "routines"} onClick={() => setPick("routines")} />
    <h3 ref={recurring} id="schedule-Recurring" tabIndex={-1}>Recurring · {page?.total ?? "…"}</h3>
    <ListFeedback name="Recurring" read={scheduleRead} loaded={!!schedules} />
    {schedules && !schedules.length && <EmptyState icon={<ClockIcon size={20} />} title="No recurring schedules yet">
      Each run starts a ticket on this board. Times are local to this computer.
    </EmptyState>}
    {(["on", "paused", "finished"] as const).map(group => groups[group].length > 0 && <section key={group}>
      {group === "finished" && <>
        <button className="btn small danger" onClick={() => { if (page?.batch) { finished.move(0); setConfirmAll({ count: page.finished, batch: page.batch }); } }}>{page?.finished === 1 ? "Delete finished schedule" : `Delete all ${page?.finished} finished schedules`}</button>
        <p className="muted small">{page?.finished === 1 ? "This ran" : "These ran"} once and would only run again next year.</p>
      </>}
      {groups[group].map(s => <RoutineItem key={s.id} title={s.name} subtitle={s.summary} status={state(s)}
        selected={active === s.id} onClick={() => setPick(s.id)} />)}
    </section>)}
    <Pager label="Recurring schedules" page={page} move={to => { setPick(null); scheduleRead.move(to); }} />
    <button className="btn icon-label" disabled={busy === "checkin"} onClick={setUpCheckins}>
      <SparkIcon size={14} aria-hidden /> {busy === "checkin" ? "Opening…" : "Proactive check-ins"}
    </button>
    <details className="small muted"><summary>How schedules work</summary>
      Each run starts a ticket here. Times are local to this computer. Runs happen while ckanban is running, with one missed run caught up on start.
      Proactive check-ins ask a teammate to check every work hour and tell you when something needs you.
    </details>
    {phone && !pick && <FormError>{err}</FormError>}
  </>;
  const detail = (s: Schedule) => {
    const done = scheduleGroup(s) === "finished";
    return <RoutineDetail key={s.id} slug={profile.slug} kind="schedule" id={s.id} name={s.name} status={state(s)}
      subtitle={<>{s.summary} · {ownerLine(whoOf(s), whoData)}</>} refresh={tickets} onOpenTicket={onOpenTicket}
      last={s.lastFiredAt ? when(s.lastFiredAt) : "Not run yet"}
      next={done ? "Finished" : !s.enabled ? "Paused" : s.nextRunAt ? when(s.nextRunAt) : "Unknown"}
      actions={<>
        {!done && <>
          <button className="btn primary" disabled={!!busy} onClick={() => runNow(s)}>{busy === `run:${s.id}` ? "Starting…" : "Run now"}</button>
          <button className="btn" disabled={!!busy} onClick={() => toggle(s)}>{s.enabled ? "Pause" : "Resume"}</button>
          <button className="btn" onClick={() => openForm(s)}>Edit</button>
        </>}
        <button className="btn ghost danger" onClick={() => setConfirm(s)}>Delete</button>
      </>}
      issue={<>
        {s.lastError && <div className="mcp-msg">Last run failed to start: {s.lastError}</div>}
        {!s.enabled && !done && <div>{stateLine(s, "paused")}</div>}
        {!done && s.teammateGone && <div className="mcp-msg">Teammate unavailable. Check Setup.</div>}
        {!done && <ModelWarningChip warning={modelWarning(s.model, s.modelGone)} />}
      </>}
      setup={setup(s)} history={<History slug={profile.slug} schedule={s} tickets={tickets} onOpenTicket={onOpenTicket} />} />;
  };
  return (
    <>
    <div className="sr-only" role="status">{announcement}</div>
    <RoutinePage title="Schedules" onClose={onClose} action={newButton} list={list} back={phone && pick ? back : undefined}>
      {(!phone || pick) && <>
        {phone && selected && scheduleRead.failed && <ListFeedback name="Recurring" read={scheduleRead} loaded />}
        <FormError>{err}</FormError>
        {note && <div role="status">{note}</div>}
        {active === "jobs" ? <section className="sched-group">
          <h3 id="schedule-Upcoming" tabIndex={-1}>One-time jobs</h3>
          <UpcomingJobs key={jobFilter} slug={profile.slug} tick={jobTick} tickets={tickets} filter={jobFilter} onFilter={onJobFilter}
            onOpenTicket={id => afterPendingBack(() => onOpenTicket(id))} />
        </section> : active === "routines" ? whoData.bots.length ?
          <ScheduleRoutines slug={profile.slug} bots={whoData.bots} initial={routineBot ?? whoData.bots[0].value} /> :
          <p>{whoData.problem || (whoData.teammates ? "No teammates with routines yet." : "Loading teammates…")}</p> :
          selected && (!pick || pick === selected.id) ? detail(selected) :
          pick ? <ListFeedback name="Recurring" read={scheduleRead} loaded={false} /> : null}
      </>}
    </RoutinePage>
      {confirm && (
        <ConfirmDialog
          title={`Delete ${confirm.name}?`}
          confirmLabel="Delete"
          busyLabel="Deleting…"
          onCancel={() => setConfirm(null)}
          onConfirm={async () => {
            const dialog = confirmation.current;
            await api.deleteSchedule(profile.slug, confirm.id);
            if (!dialog?.isConnected) return;
            removed.current = confirm;
            setAnnouncement("");
            // Clearing an explicit selection already reloads the list.
            if (!pick) void scheduleRead.load();
            back();
            setConfirm(null);
          }}
        >
          <p ref={confirmation}>No more tickets will be created from it. Tickets it already created stay on the board.</p>
        </ConfirmDialog>
      )}
      {confirmAll && (
        <ConfirmDialog
          title={`Delete ${confirmAll.count} finished schedule${confirmAll.count === 1 ? "" : "s"}?`}
          confirmLabel={confirmAll.count === 1 ? "Delete" : `Delete all ${confirmAll.count}`}
          busyLabel="Deleting…"
          onCancel={() => setConfirmAll(null)}
          onConfirm={async () => {
            // Continue only while the remaining IDs match what was confirmed.
            let batch: string | null = confirmAll.batch;
            while (batch) {
              const part = await api.finishedSchedules(profile.slug, 0);
              if (part.batch !== batch) throw Error("Finished schedules changed. Close and review the list again.");
              for (const s of part.rows) await api.deleteSchedule(profile.slug, s.id);
              batch = part.next;
            }
            setConfirmAll(null);
          }}
        >
          <p>{confirmAll.count === 1 ? "It already ran on its one date. Tickets it created stay on the board." : "They already ran on their one date. Tickets they created stay on the board."}</p>
          <ListFeedback name="Finished" read={finished} loaded={!!finished.page} />
          <ul className="sched-del-list">{finished.page?.rows.map((s) => <li key={s.id}>{s.name}</li>)}</ul>
          <Pager label="Finished schedules" page={finished.page} move={finished.move} />
        </ConfirmDialog>
      )}
    </>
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
