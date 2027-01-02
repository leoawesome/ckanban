import { ScheduleRoutines, type RoutineMate } from "../team/BotRoutines";
import { Fragment, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import {
  api, type CronPreview, type ScheduleTrigger, type Outcome, type Profile, type Schedule, type ScheduleHistoryItem, type ScheduleInput, type Status,
  type Ticket, type TicketMode,
} from "../../lib/api";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { UpcomingJobs } from "./Jobs";
import { DescriptionEditor } from "../ticket/DescriptionEditor";
import { FeaturePicker } from "../board/FeaturePicker";
import { Modal } from "../../components/Modal";
import { ListFeedback, Pager, useRoutinePage, RoutinePage, RoutineItem, RoutineDetail } from "./RoutinePage";
import { ALL_BOARDS, BoardErrors, BoardMark, boardOf, byBoard, itemKey, itemOf, ownBoard, useAskBoard, useBoardTickets } from "./boards";
import { ClockIcon, PlusIcon, SparkIcon } from "../../components/icons";
import { PhoneBar } from "./AutomationsDialog";
import { useSaveSend } from "./saveSend";
import { formChanges } from "./formChanges";
import { hasTime, pickTiming, readCron, TIMING_KINDS, WEEK, writeCron, type Timing } from "./cronTime";
import { toast } from "../../components/toast";
import { EmptyState, FormError, SaveButton, LoadState } from "../../components/formParts";
import { useLoadAgain } from "../../hooks/useLoadAgain";
import { useDiscardAsk } from "../../hooks/useDiscardAsk";
import { afterPendingBack, useBackEntry } from "../../app/backEntry";
import { ModeToggle } from "../../components/ModeToggle";
import { TagChip, TagEditor } from "../board/Tags";
import { scheduleGroup, type ScheduleGroup } from "./scheduleGroups";
import { timeAgo, timeUntil } from "../../lib/time";
import { useNow } from "../../hooks/useNow";
import { KeyHint } from "../../components/KeyHint";
import { usePhone } from "../../hooks/usePhone";
import { planOf, planPct } from "../../lib/plan";
import { modelWarning, usedVersion } from "../../lib/models";
import { ModelWarningBanner, ModelWarningChip } from "../ticket/ModelWarning";
import { allowedText, realPicks } from "../browsers/browserLabels";
import { boardAllowed, BrowserChoice, choiceDraft, choicePicks, choiceProblem, ownPicks, picksText, useBrowsers } from "../browsers/BrowserChoice";
import type { BrowserPick, BrowsersState } from "../../lib/api";
import { TicketText } from "../../components/TicketText";
import { Markdown } from "../chat/Transcript";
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

/** A change by Dreaming, the nightly run (contracts/data-files.md, a schedule's history): it has no ticket. */
const isDreaming = (by: Schedule["pausedBy"] | { ticketId: string }) => !!by && by !== "user" && by.ticketId === "dreaming";

const FIELD_LABEL: Record<string, string> = {
  name: "name", title: "ticket title", body: "what to do", mode: "mode", cron: "timing", enabled: "on/off", skipIfRunning: "skip setting", tags: "tags",
  quiet: "quiet setting", model: "model", partOf: "where runs go", browsers: "browsers",
  teammate: "teammate", provider: "AI", effort: "effort",
};

/** Who can run a schedule: the board's AIs (with models and efforts), its teammates; each null
 *  while loading (or when its fetch failed: lines then name models by id and the sheet says it is loading). */
interface WhoData {
  bots: RoutineMate[];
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
  return { bots: mates?.teammates.flatMap(m => m.botId ? [{ value: m.botId, label: m.label, name: m.name, handle: m.handle ?? m.name }] : []) ?? [], ais: gallery?.ais ?? null, teammates, handle: botNames(mates), problem: error || mates?.defaultProblem,
    starter: mates?.teammates.find(m => m.isDefault)?.name };
}

function ownerLine(w: ScheduleWho, data: WhoData) {
  const line = whoLine(w, data.ais, data.teammates);
  return w.teammate ? line.replace(w.teammate, data.handle(w.teammate)) : "No teammate assigned";
}

/** The face of who runs a schedule: the teammate with its AI's badge, or the AI's own. */
function WhoFace({ who, teammates, size = 20 }: { who: ScheduleWho; teammates: TeammateOption[] | null; size?: number }) {
  if (!who.teammate) return null;
  const t = teammates?.find((x) => x.name === who.teammate);
  return <TeammateAvatar name={who.teammate} ai={t ? teammateRuns(t).provider : null} size={size} />;
}

/** A schedule and the board it is on. */
type OnBoard = Schedule & { board: string };
type SchedulePage = Awaited<ReturnType<typeof api.allSchedules>>;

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
export function SchedulesDialog({ head, scope: shown, boards: known, onDirty, routineBot, profile, scheduleTick, jobTick, jobFilter, onJobFilter, tickets, onOpenTicket: openOn }: {
  /** The page's tabs. */
  head?: ReactNode;
  /** Whose schedules to show: a board, or ALL_BOARDS (default: the top bar's board). */
  scope?: string;
  boards?: Profile[];
  /** Whether an edit here is unsaved. */
  onDirty?: (dirty: boolean) => void;
  routineBot?: string;
  /** The top bar's board, whose tickets `tickets` are. */
  profile: Profile;
  scheduleTick: number;
  jobTick: number;
  jobFilter: string | null;
  onJobFilter: (ticketId: string | null) => void;
  tickets: Ticket[];
  onOpenTicket: (id: string, board: string) => void;
}) {
  const home = profile.slug;
  const scope = shown ?? home;
  const all = scope === ALL_BOARDS;
  const boards = known ?? [profile];
  /** The open form, on its item's own board; `scope`: a board switch closes it. */
  const [form, setForm] = useState<{ scope: string; board: string; target: OnBoard | "new" } | null>(null);
  const editing = form?.scope === scope ? form.target : null;
  if (form && !editing) setForm(null);
  const initial = jobFilter ? "jobs" : routineBot ? "routines" : null;
  const [pick, setPick] = useState<string | null>(initial);
  useEffect(() => { if (initial) setPick(initial); }, [initial]);
  const [confirm, setConfirm] = useState<OnBoard | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  /** The finished schedules "Delete all N" asks about. */
  const [confirmAll, setConfirmAll] = useState<{ board: string; count: number; batch: string } | null>(null);
  const phone = usePhone();
  useBackEntry(phone && !!pick, () => { setPick(null); onJobFilter(null); }, { keep: true });
  const browserState = useBrowsers();
  useNow();
  const listOnly = (phone && !pick) || pick === "jobs" || pick === "routines";
  const recurring = useRef<HTMLHeadingElement>(null);
  const removed = useRef<OnBoard | null>(null);
  const confirmation = useRef<HTMLParagraphElement>(null);
  const [announcement, setAnnouncement] = useState("");
  const scheduleRead = useRoutinePage(scope + ":" + pick + ":" + listOnly, scheduleTick, async (offset): Promise<SchedulePage> => {
    const item = listOnly ? undefined : itemOf(pick);
    if (all) return api.allSchedules(offset, item, listOnly);
    const own = await api.schedulePage(scope, offset, item?.id, listOnly);
    return { ...ownBoard(own, scope), boards: [{ ...boardOf(boards, scope), total: own.total, finished: own.finished, batch: own.batch }] };
  });
  const page = scheduleRead.page;
  const schedules = page?.rows;
  const special = pick === "jobs" || pick === "routines";
  const selected = page?.detail;
  // Routines and their suggestions follow the board shown; with all boards, the top bar's.
  const listBoard = all ? home : scope;
  const itemBoard = editing ? form!.board : special ? listBoard : selected?.board ?? listBoard;
  const whoData = useWhoData(itemBoard);
  const { tickets: formTickets, tags: formTags } = useBoardTickets(editing ? itemBoard : null, home, tickets);
  const { pickBoard, askBoard } = useAskBoard(scope, home, boards);
  // Return focus once, after the confirm dialog restores its opener. A later
  // page refresh must never pull focus back from another control.
  useEffect(() => {
    if (!confirm && removed.current) recurring.current?.focus();
  }, [confirm]);
  useEffect(() => {
    const deleted = removed.current;
    if (!deleted) return;
    if (pick || confirm) { removed.current = null; return; }
    if (!page || !scheduleRead.current || page.rows.some(s => itemKey(s) === itemKey(deleted))) return;
    removed.current = null;
    const position = page.total ? `Showing ${page.offset + 1} to ${page.offset + page.rows.length} of ${page.total}.` : "No recurring schedules left.";
    setAnnouncement(`Deleted ${deleted.name}. ${position}`);
  }, [confirm, pick, page, scheduleRead.current]);
  const finished = useRoutinePage(confirmAll?.board ?? scope, confirmAll,
    offset => api.finishedSchedules(confirmAll!.board, offset), !!confirmAll);
  /** The open form has unsaved edits: closing it or the window asks first. */
  const [formDirty, setFormDirty] = useState(false);
  const [jobDirty, setJobDirty] = useState(false);
  const dirty = !!editing ? formDirty : jobDirty;
  useEffect(() => onDirty?.(dirty), [dirty]);
  useEffect(() => () => onDirty?.(false), []);
  const ask = useDiscardAsk(!!editing && formDirty);
  const closeForm = () => ask.leave(() => { setForm(null); setFormDirty(false); });
  const openForm = (board: string, target: OnBoard | "new") => { setFormDirty(false); setForm({ scope, board, target }); };
  // Phone: Back from the form's own screen goes to the list first.
  useBackEntry(phone && !!editing, closeForm);

  const act = async (key: string, fn: () => Promise<unknown>) => {
    setBusy(key);
    setErr(null);
    try {
      await fn();
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setBusy(null);
    }
  };

  const setUpCheckins = () => pickBoard("Proactive check-ins", board => void act("checkin", async () => {
    const t = await api.checkinSetup(board);
    openOn(t.id, board);
  }));

  const runNow = (s: OnBoard) => act(`run:${itemKey(s)}`, async () => {
    const { entry } = await api.runSchedule(s.board, s.id);
    if (entry.kind === "skipped") toast(`Skipped, the previous one isn't finished: ${s.name}`);
    else if (entry.kind === "error") setErr(`${s.name}: ${entry.message}`);
    else toast(`Ticket created and started: ${s.name}`, { tone: "ok" });
  });

  const toggle = (s: OnBoard) => act(`toggle:${itemKey(s)}`, () => api.updateSchedule(s.board, s.id, { enabled: !s.enabled }));

  /** The coloured line under the name: when it runs next, who paused it, or when it ran. */
  const stateLine = (s: OnBoard, g: ScheduleGroup) => {
    if (g === "finished") return s.lastFiredAt ? <>Ran {when(s.lastFiredAt)}</> : <>Finished</>;
    if (g === "on") return s.nextRunAt ? <>Next run {when(s.nextRunAt)} ({timeUntil(s.nextRunAt)})</> : <>On, no next run found</>;
    if (!s.pausedAt) return <>Paused: won't run until you turn it on</>;
    const by = s.pausedBy;
    return (
      <>
        Paused {timeAgo(s.pausedAt)}
        {by === "user" && " by you"}
        {isDreaming(by) && " by Dreaming"}
        {by && by !== "user" && !isDreaming(by) && by.board && <> by a teammate in {by.title ?? by.ticketId} on board {by.board}</>}
        {by && by !== "user" && !isDreaming(by) && !by.board && (by.title
          ? <> by a teammate in <button type="button" className="link-btn sched-by" onClick={() => openOn(by.ticketId, s.board)}>{by.title}</button></>
          : " by a teammate in a ticket that was deleted")}
      </>
    );
  };

  /** Everything else, as one muted line of plain text. */
  const metaLine = (s: Schedule, g: ScheduleGroup) => {
    const parts: string[] = [s.summary];
    if (g !== "finished") {
      parts.push(s.mode === "auto" ? "Just do it" : "Ask first");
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

  const setup = (s: OnBoard) => {
    const g = scheduleGroup(s);
    const done = g === "finished";
    const warn = done ? null : modelWarning(s.model, s.modelGone);
    // The page's top already shows its name, its state and when it runs. A finished one says Finished there, also while its run works.
    const works = done && s.active;
    return (
      <div className="sched-setup">
            {(works || !!s.tags?.length) && <div className="mcp-name">
              {works && <span className="badge running"><span className="spinner" /> Running</span>}
              {s.tags?.map((t) => <TagChip key={t} name={t} />)}
            </div>}
            <div className="muted small sched-meta">
              {!done && <><span className="sched-who"><WhoFace who={whoOf(s)} teammates={whoData.teammates} />{ownerLine(whoOf(s), whoData)}</span> · </>}
              {metaLine(s, g)}
            </div>
            {!done && s.teammateGone && <div className="mcp-msg" role="status">{whoWarning({ ...whoOf(s), teammate: s.teammate && whoData.handle(s.teammate) || null }, whoData.ais, { teammateGone: true, clock: clockTime })}</div>}
            <ModelWarningBanner warning={warn} onSwitch={(model) => act(`model:${itemKey(s)}`, () => api.updateSchedule(s.board, s.id, { model }))} />
            <h3>{s.title}</h3>
            <Markdown tagsAsTyped wholeLinks text={s.body} />
      </div>
    );
  };

  // Without schedules a computer's right half has nothing of its own to show: One-time jobs, until something is picked.
  const nothingElse = !phone && !pick && scheduleRead.current && !page?.total;
  const active = nothingElse ? "jobs" : special || !scheduleRead.current ? pick : selected ? itemKey(selected) : undefined;
  // A new time typed there makes it the user's choice, so a schedule that appears doesn't take its place.
  useEffect(() => { if (nothingElse && jobDirty) setPick("jobs"); }, [nothingElse, jobDirty]);
  useEffect(() => {
    if (pick && !special && scheduleRead.current && (!selected || itemKey(selected) !== pick)) setPick(null);
  }, [pick, special, scheduleRead.current, selected?.id, selected?.board]);
  const back = () => { setPick(null); onJobFilter(null); };
  const state = (s: NonNullable<typeof schedules>[number]) => scheduleGroup(s) === "finished" ? "Finished" : s.active ? "Running" :
    s.lastError ? "Needs attention" : s.enabled ? "Active" : "Paused";

  // Editing (or making) one opens its own screen: the form only, with a back arrow on a phone.
  const editingSchedule = editing && editing !== "new" ? selected && itemKey(selected) === itemKey(editing) ? selected : editing : null;
  if (editing) {
    const board = boardOf(boards, itemBoard);
    const formTitle = (editingSchedule ? `Edit ${editingSchedule.name}` : "New schedule") + (phone && itemBoard === home ? "" : ` · ${board.name}`);
    return (
      <Modal title={formTitle} onClose={() => { setForm(null); setFormDirty(false); }} wide bare={phone} guard={formDirty} guardKind="changes"
        className={phone ? "auto-modal sched-form-modal" : "sched-form-modal"}>
        {phone && <PhoneBar title={formTitle} onBack={closeForm} />}
        <div className={phone ? "auto-scroll sched-form-scroll" : "sched-form-scroll"}>
          <ScheduleForm key={editingSchedule ? itemKey(editingSchedule) : "new"} slug={itemBoard} initial={editingSchedule ?? undefined} knownTags={formTags} tickets={formTickets}
            browserState={browserState} boardPicks={ownPicks(boards.find(b => b.slug === itemBoard) ?? profile)} whoData={whoData}
            onDirty={setFormDirty} onCancel={closeForm} onSaved={open => { if (open) { setForm(null); setFormDirty(false); } scheduleRead.refresh(); }} />
        </div>
        {ask.dialog}
      </Modal>
    );
  }

  const newButton = (
    <button className="btn primary icon-label" aria-label="New schedule" title="New schedule (Shift+N)" data-new onClick={() => pickBoard("New schedule", board => openForm(board, "new"))}><PlusIcon size={14} aria-hidden /> {phone ? "New" : "New schedule"}<KeyHint keys="⇧N" /></button>
  );

  const list = <>
    <RoutineItem title="One-time jobs" subtitle="Upcoming and past jobs" selected={active === "jobs"} onClick={() => setPick("jobs")} />
    <RoutineItem title="Routines" subtitle="Work by teammate" selected={active === "routines"} onClick={() => setPick("routines")} />
    <h3 ref={recurring} id="schedule-Recurring" tabIndex={-1} className={all ? "sr-only" : undefined}>Recurring{all && " on all boards"} · {page?.total ?? "…"}</h3>
    <ListFeedback name="Recurring" read={scheduleRead} loaded={!!schedules} />
    {schedules && !page.total && !scheduleRead.failed && !page.boards.some(b => b.error) && <EmptyState icon={<ClockIcon size={20} />} title="No recurring schedules yet">
      Each run starts a ticket on {all ? "its" : "this"} board. Times are local to this computer.
    </EmptyState>}
    {all && <BoardErrors boards={page?.boards} retry={scheduleRead.retry} />}
    {byBoard(schedules ?? []).map(({ board, rows }) => {
      const info = page?.boards.find(b => b.slug === board);
      return <Fragment key={board}>
        {all && <h3 className="routine-group"><BoardMark board={boardOf(boards, board)} /> · {info?.total}</h3>}
        {/* On (soonest first), Paused, then Finished (latest run first), as the server sorts them. */}
        {(["on", "paused", "finished"] as const).map(group => {
          const items = rows.filter(s => scheduleGroup(s) === group);
          const done = info?.finished ?? 0;
          return items.length > 0 && <section key={group}>
            {group === "finished" && <>
              <button className="btn small danger" onClick={() => { if (info?.batch) { finished.move(0); setConfirmAll({ board, count: done, batch: info.batch }); } }}>{done === 1 ? "Delete finished schedule" : `Delete all ${done} finished schedules`}</button>
              <p className="muted small">{done === 1 ? "This ran" : "These ran"} once and would only run again next year.</p>
            </>}
            {items.map(s => <RoutineItem key={s.id} title={s.name} subtitle={s.summary} status={state(s)} on={group === "on"}
              selected={active === itemKey(s)} onClick={() => setPick(itemKey(s))} />)}
          </section>;
        })}
      </Fragment>;
    })}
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
  const detail = (s: OnBoard) => {
    const done = scheduleGroup(s) === "finished";
    const own = s.board === home;
    const onOpenTicket = (id: string) => openOn(id, s.board);
    return <RoutineDetail key={itemKey(s)} slug={s.board} board={boardOf(boards, s.board)} kind="schedule" id={s.id} name={s.name} status={state(s)} on={scheduleGroup(s) === "on"}
      subtitle={<>{s.summary} · {ownerLine(whoOf(s), whoData)}</>} refresh={own ? tickets : scheduleTick} onOpenTicket={onOpenTicket}
      last={s.lastFiredAt ? when(s.lastFiredAt) : "Not run yet"}
      lastFiredAt={s.lastFiredAt}
      next={done ? "Finished" : !s.enabled ? "Paused" : s.nextRunAt ? when(s.nextRunAt) : "Unknown"}
      actions={<>
        {!done && <>
          <button className="btn primary" disabled={!!busy} onClick={() => runNow(s)}>{busy === `run:${itemKey(s)}` ? "Starting…" : "Run now"}</button>
          <button className="btn" disabled={!!busy} onClick={() => toggle(s)}>{s.enabled ? "Pause" : "Resume"}</button>
          <button className="btn" onClick={() => openForm(s.board, s)}>Edit</button>
        </>}
        <button className="btn ghost danger" onClick={() => setConfirm(s)}>Delete</button>
      </>}
      issue={<>
        {s.lastError && <div className="mcp-msg">Last run failed to start: {s.lastError}</div>}
        {!s.enabled && !done && <div>{stateLine(s, "paused")}</div>}
        {!done && s.teammateGone && <div className="mcp-msg">Teammate unavailable. Check Setup.</div>}
        {!done && <ModelWarningChip warning={modelWarning(s.model, s.modelGone)} />}
      </>}
      setup={setup(s)} history={<History slug={s.board} schedule={s} tickets={own ? tickets : []} onOpenTicket={onOpenTicket} />} />;
  };
  return (
    <>
    <div className="sr-only" role="status">{announcement}</div>
    <RoutinePage title="Schedules" item={pick === "jobs" ? "One-time jobs" : pick === "routines" ? "Routines" : selected?.name} head={head} action={newButton} list={list} back={phone && pick ? back : undefined}>
      {(!phone || pick) && <>
        {phone && selected && scheduleRead.failed && <ListFeedback name="Recurring" read={scheduleRead} loaded />}
        <FormError>{err}</FormError>
        {active === "jobs" ? <section className="sched-group">
          <h2 id="schedule-Upcoming" tabIndex={-1} className={phone ? "sr-only" : undefined}>One-time jobs</h2>
          <UpcomingJobs key={jobFilter} slug={home} scope={scope} boards={boards} onDirty={setJobDirty} tick={jobTick} tickets={tickets} filter={jobFilter} onFilter={onJobFilter}
            onOpenTicket={(id, board) => afterPendingBack(() => openOn(id, board))} />
        </section> : active === "routines" ? whoData.bots.length ?
          <ScheduleRoutines key={listBoard} slug={listBoard} boardName={boardOf(boards, listBoard).name} bots={whoData.bots} initial={routineBot ?? whoData.bots[0].value} /> :
          <p>{whoData.problem || (whoData.teammates ? "No teammates with routines yet." : "Loading teammates…")}</p> :
          selected && (!pick || pick === itemKey(selected)) ? detail(selected) :
          pick ? <ListFeedback name="Recurring" read={scheduleRead} loaded={false} /> : null}
      </>}
    </RoutinePage>
      {askBoard}
      {confirm && (
        <ConfirmDialog
          title={`Delete ${confirm.name}?`}
          confirmLabel="Delete"
          busyLabel="Deleting…"
          onCancel={() => setConfirm(null)}
          onConfirm={async () => {
            const dialog = confirmation.current;
            await api.deleteSchedule(confirm.board, confirm.id);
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
              const part = await api.finishedSchedules(confirmAll.board, 0);
              if (part.batch !== batch) throw Error("Finished schedules changed. Close and review the list again.");
              for (const s of part.rows) await api.deleteSchedule(confirmAll.board, s.id);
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
                  : isDreaming(e.by)
                  ? <span className="muted small">Dreaming</span>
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

const GONE = "This schedule was deleted.";

function ScheduleForm({ slug, initial, knownTags, tickets, browserState, boardPicks, whoData, onSaved, onCancel, onDirty }: {
  slug: string; initial?: Schedule; knownTags: { name: string; count: number }[]; tickets: Ticket[];
  /** `open`: this form is still showing, so it can close now. */
  onSaved: (open: boolean) => void;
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
  const [cron, setCron] = useState(initial?.cron ?? "0 9 * * *");
  /** The choice, time and day shown. `cron` is what is saved: only touching these writes it anew. */
  const [timing, setTiming] = useState(() => readCron(cron));
  const setWhen = (next: Timing) => {
    setTiming(next);
    setCron(writeCron(next) ?? cron);
  };
  const custom = timing.kind === "custom";
  const noTime = hasTime(timing.kind) && !timing.time;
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
  const choicesRef = useRef<HTMLDivElement>(null);
  const send = useSaveSend();
  const expr = cron.trim();
  const [attempt, setAttempt] = useState(0);
  // Even returning to the same expression after an edit needs a fresh result.
  const request = useMemo(() => ({ expr, attempt }), [expr, attempt]);
  const [result, setResult] = useState<{ request: typeof request; preview: CronPreview | null }>();
  const current = result?.request === request ? result : undefined;
  const preview = current?.preview;
  const failed = preview === null;
  // Kept while the timing is checked again: once it was gone, a check that keeps failing would count as a new error each time.
  const [lost, setLost] = useState<{ expr: string; error: string } | null>(null);
  const checkAgain = useLoadAgain(lost?.expr === expr ? lost.error : null, () => setAttempt(n => n + 1));
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** The timing field was left once: only then does its error show (not while typing). */
  const [cronTouched, setCronTouched] = useState(false);
  const formNow = JSON.stringify([name, title, body, mode, cron, noTime, skipIfRunning, tags, quiet, picked, modelEdit, partOf, browsers]);
  const [formOpened] = useState(formNow);
  // Once sent, leaving the form cannot discard the request. Restore the guard on failure.
  useEffect(() => { onDirty(!busy && formNow !== formOpened); }, [busy, formNow]);

  useEffect(() => {
    if (!request.expr) return;
    let live = true;
    const timer = setTimeout(() => {
      api.cronPreview(request.expr).then(
        preview => { if (live) { setResult({ request, preview }); setLost(null); } },
        e => { if (live) { setResult({ request, preview: null }); setLost({ expr: request.expr, error: e.message }); } },
      );
    }, 200);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [request]);

  const cronBad = !expr || preview?.valid === false;
  const showCronError = (cronBad || noTime) && (cronTouched || (!custom && !noTime));
  const browserProblem = browserState ? choiceProblem(browsers, boardAllowed(browserState, boardPicks), browserState) : null;
  const blocker = !name.trim() ? "Give it a name to save." : !title.trim() ? "Add the ticket title to save."
    : noTime ? "Choose a time to save."
    : cronBad ? "Fix the timing to save."
    : failed ? "Retry the timing check to save."
    : !preview?.valid ? "Checking timing…"
    : browserProblem ? `Browsers: ${browserProblem}`
    : !initial && !who.teammate ? whoData.problem || "Choose a teammate for this schedule."
    : selected && !whoData.teammates?.some(t => t.name === selected) ? "Choose an available teammate."
    : initial && !selected && !modelEdit ? null
    : whoProblem(who, whoData.ais) ? `Runs on: ${whoProblem(who, whoData.ais)}` : null;

  const fields = { name: name.trim(), title: title.trim(), body, mode, cron: expr, skipIfRunning, tags, quiet, partOf: partOf || null };
  const [opened] = useState({ fields, browsers });
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if (blocker) { setCronTouched(true); return; }
    // Who runs it goes along only when picked here. Both browser picks are read the same way, so one that is gone is no change.
    const runsOn = !initial || picked ? whoInput(who) : { model: modelEdit };
    const picks = (d: typeof browsers) => ({ browsers: browserState ? choicePicks(d, browserState) : choicePicks(d) });
    const save = async () => {
      if (!initial) return api.createSchedule(slug, { ...fields, ...picks(browsers), ...runsOn });
      const patch = { ...formChanges({ ...fields, ...picks(browsers) }, { ...opened.fields, ...picks(opened.browsers) }), ...runsOn };
      try {
        return await api.updateSchedule(slug, initial.id, patch);
      } catch (e: any) {
        throw e.status === 404 && /^schedule .+ not found$/.test(e.message) ? new Error(GONE) : e;
      }
    };
    void send(fields.name, save, {
      start: () => { setBusy(true); setErr(null); },
      failed: m => { setErr(m === GONE ? `${GONE} Copy your text before you close.` : m); setBusy(false); },
      saved: onSaved,
    });
  };

  return (
    <form className="mcp-add" onSubmit={submit}>
      {/* Native controls and custom pickers lock together. Keep the exit outside. */}
      <fieldset disabled={busy} style={{ display: "contents" }} {...(busy && { inert: "" })}>
      <div className="row two">
        <label>
          <span>Name<span className="req" aria-hidden>*</span></span>
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Monday order list" autoFocus aria-required="true" />
        </label>
        <label>
          <span>Ticket title<span className="req" aria-hidden>*</span></span>
          <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Order list {date}" aria-required="true" aria-describedby={`${ids}-title-help`} />
        </label>
      </div>
      <span id={`${ids}-title-help`} className="muted small field-help-tight"><code>{"{date}"}</code> and <code>{"{time}"}</code> in the title become the run's date and time.</span>
      <label>
        What to do
        <DescriptionEditor slug={slug} value={body} setValue={setBody} inputRef={bodyRef} rows={5}
          placeholder="What your teammate should do each time: context, steps, what done looks like." />
      </label>
      <div className="field">
        <div className="field-label">When</div>
        <div ref={choicesRef} className="segmented sched-presets" role="radiogroup" aria-label="How often">
          {TIMING_KINDS.map(({ kind, label }) => (
            <button key={kind} disabled={busy} type="button" role="radio" aria-checked={timing.kind === kind} className={timing.kind === kind ? "on" : ""}
              onClick={() => { if (kind !== timing.kind) { setCronTouched(false); setWhen(pickTiming(timing, kind, cron)); } }}>
              {label}
            </button>
          ))}
        </div>
        {hasTime(timing.kind) && <div className="sched-time">
          <input type="time" value={timing.time} onChange={(e) => setWhen({ ...timing, time: e.target.value })} onBlur={() => setCronTouched(true)}
            aria-label="Time" aria-invalid={(showCronError && noTime) || undefined} aria-describedby={`${ids}-cron-help`} />
          {timing.kind === "weekly" && <Select ariaLabel="Day" value={timing.day} options={WEEK} onChange={(day) => setWhen({ ...timing, day })} />}
        </div>}
        {custom && <input ref={timingRef} className="mono" value={cron} onChange={(e) => setCron(e.target.value)} onBlur={() => setCronTouched(true)}
          placeholder="min hour day-of-month month day-of-week" aria-label="Timing line" spellCheck={false} autoCapitalize="off" autoCorrect="off"
          aria-invalid={showCronError || undefined} aria-describedby={`${ids}-cron-help`} />}
        <span id={`${ids}-cron-help`} role="status" className={failed || showCronError ? "field-error" : "muted small"}>
          {noTime ? "Choose a time."
            : failed ? "Couldn’t check this timing."
            : showCronError ? expr
              ? `This timing line doesn't work: ${preview?.error}. Pick a time above, or type a line like 0 9 * * 1.`
              : "Pick a time above, or type a line like 0 9 * * 1 (Mondays at 09:00)."
            : cronBad ? "Five parts: minute, hour, day of month, month, day of week."
            : preview?.valid ? <>{preview.summary}. Next: {preview.next.map(when).join(" · ")}</>
            : "Checking timing…"}
        </span>
        {failed && !noTime && <button type="button" className="btn" onClick={() => {
          // The button goes while it checks: the focus stays in "When" (the time field itself could open a phone's picker).
          (timingRef.current ?? choicesRef.current?.querySelector<HTMLElement>("[aria-checked=true]"))?.focus();
          checkAgain();
        }}>Retry</button>}
      </div>
      <div className="field">
        <div className="field-label">How the ticket starts</div>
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
              ? [{ value: who.teammate ?? "", label: initial ? ownerLine(who, whoData) : "Choose a teammate", disabled: true }] : []),
            ...(whoData.teammates ?? []).map(t => ({ value: t.name, label: `@${whoData.handle(t.name)}`, hint: t.about })),
          ]} />
        <span className="muted small">{who.teammate ? ownerLine(who, whoData) : initial ? "Keeps this schedule’s saved settings." : whoData.problem || "Choose a teammate in Team."}</span>
      </div>
      <ModelWarningBanner warning={modelWarning(model, initial?.model === model ? initial?.modelGone : null)} onSwitch={async (m) => setModelEdit(m)} />
      <label>
        Where each run goes
        <FeaturePicker tickets={tickets} value={partOf} saved={initial?.partOf ? { id: initial.partOf, title: initial.partOfTitle ?? null } : undefined} onChange={setPartOf} maker="schedule" />
      </label>
      {partOf && (
        <span className="muted small field-help-tight">
          Each run shows in that feature's Tasks tab instead of on the board. It tells the feature's main chat only when it needs you, is blocked, failed or hit the usage limit. If the main ticket is in Done, each run moves it back to Review so you see that something ran.
        </span>
      )}
      {browserState && (browserState.boardBrowsers.length > 0 || !!initial?.browsers?.length) && (() => {
        const board = allowedText(browserState, boardPicks, "inline");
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
      <div className="sched-foot">
        <FormError>{err}</FormError>
        <div className="form-actions">
          {busy && <span role="status" className="why-off sched-why">Saving continues if you close this form.</span>}
          {blocker && !busy && <span className="why-off sched-why">{blocker}</span>}
          <button type="button" className="btn ghost" onClick={onCancel}>{busy ? "Close" : "Cancel"}</button>
          <SaveButton busy={busy} disabled={!!blocker} title={blocker ?? undefined}>{initial ? "Save" : "Create schedule"}</SaveButton>
        </div>
      </div>
    </form>
  );
}
