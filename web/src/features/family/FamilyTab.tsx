// The Tasks tab (DrawerTab "family"): on a feature's top ticket its status on top (StatusBlock), then the whole feature below its top ticket (that ticket's row too when a group inside it is open), grouped and folded, with each ticket's model, cost and
// status, a short view of the clicked row, the plan controls of a main ticket, and "Add tickets…" (GatherDialog).
import { useTaskReturn } from "./useTaskReturn";
import { PlanLine } from "../board/PlanLine";
import { PlanSteps } from "../board/PlanSteps";
import { planFoot, planLive, progressLine, stepDuration } from "../board/runPlan";
import { resolveRun, runText, type ClaudeDefaults } from "../../lib/models";
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api, COLUMNS, type FamilyViewRow, type Profile, type Ticket } from "../../lib/api";
import { afterWords, childrenByParent, dependencies, familyOf, runsTasks, familyState, featureRows, featureTasks, groupsOf, groupSummary, hideableCard, MAX_LEVEL, matchWords, needsFirst, newestFirst, parentLink, ranFor, settled, STATE_WORDS, shownState, subFeatureState, type FamilyRow, type FamilyState } from "./family";
import { deskWho } from "../ticket/deskView";
import { ChatTeammate, ClaudeFace } from "../chat/ConvTurn";
import { aiModelLabel, defaultAiModel } from "../../lib/aiModels";
import { useTeammates } from "../../hooks/useTeammates";
import { providerInfo, ticketProvider, useProviders } from "../../hooks/useProviders";
import { familyMood } from "../avatar/avatarMood";
import { familyText } from "./FamilyPanel";
import { Modal, ModalCancel } from "../../components/Modal";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { ChevronDownIcon, ChevronRightIcon } from "../../components/icons";
import { copyText } from "../../lib/share";
import { PlanControls } from "./PlanPanel";
import { TaskMenu } from "./TaskMenu";
import { StatusBlock, useFeatureStatus } from "../ticket/StatusBlock";
import { timeAgo } from "../../lib/time";
import { toast } from "../../components/toast";
import { Markdown } from "../chat/Transcript";
import { afterBackSteps } from "../../app/backEntry";
import { useLayer } from "../../lib/layers";
import { usePhone } from "../../hooks/usePhone";
import { usePlanRate } from "../../hooks/usePlanTotals";
import { planOf, planPct, usdToPlanPct } from "../../lib/plan";

const columnLabel = (status: string) => COLUMNS.find((c) => c.id === status)?.label ?? status;

/** A step's kind as a word on its detail line. */
const KIND_WORDS: Record<string, string> = { explore: "Research", design: "Design", build: "Build", test: "Test", review: "Review", fix: "Fix", with_you: "With you" };


/** The pill class for a status word. */
export const STATE_CLASS: Record<FamilyState, string> = {
  waiting: "wait", working: "work", done: "done", passed: "done", problem: "prob", failed: "prob", needs_you: "you", in_review: "you", paused: "wait",
};

/** A sub-feature's row: one line with its task count and Open; its tasks are its own (featureRows leaves them out). */
const subRow = (r: FamilyRow<Ticket>) => r.depth > 0 && !!r.ticket.main;

/** A row that holds others: a group or round, or any ticket with children (never a sub-feature: it opens on its own). */
const holds = (r: FamilyRow<Ticket>, kids: Map<string, unknown[]>) => !subRow(r) && ((kids.get(r.ticket.id)?.length ?? 0) > 0 || r.ticket.kind === "group" || r.ticket.kind === "round");

/** Finished rows drawn when the Done fold opens, and added by each "Show more". */
const DONE_PAGE = 50;

/** A wait shorter than this shows nothing. */
const QUIET_MS = 300;
/** A status that takes longer counts as not coming: the list shows with the plan's own panel. */
const STATUS_WAIT_MS = 10_000;

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;

/** A task's progress line from its run plan (the family view's copy, else the ticket's), as on its card. Tapping it
 *  unfolds the full plan under the row (mockup c); tapping again folds it. */
function RowPlan({ t, v, open, onToggle }: { t: Ticket; v: FamilyViewRow | undefined; open: boolean; onToggle: () => void }) {
  const plan = v?.runPlan ?? t.runPlan ?? null;
  const live = !!plan && planLive(t, plan, t.status === "in_progress" || !!t.running);
  const line = plan ? progressLine(plan, live) : null;
  if (!plan || !line) return null;
  const id = `ft-plan-${t.id}`;
  return (
    <>
      <button type="button" className="ft-plan-btn" aria-expanded={open} aria-controls={open ? id : undefined}
        aria-label={`${open ? "Fold" : "Unfold"} the plan of ${t.title}: ${line.alt}`} onClick={onToggle}>
        <ChevronRightIcon size={12} className="ft-plan-chev" aria-hidden />
        <PlanLine line={line} className="ft-plan" />
      </button>
      {open && <PlanSteps id={id} plan={plan} live={live} className="ft-plan-list" tools={v?.runTools ?? t.runTools} endedAt={t.runEndedAt} />}
    </>
  );
}

/** Until the feature's status is in: nothing for a moment, then a quiet spinner (MASTER.md, "Empty and loading states"). */
function TasksWait() {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setSlow(true), QUIET_MS);
    return () => clearTimeout(t);
  }, []);
  return <div className="empty" role="status">{slow && <><span className="spinner" aria-hidden /> Loading tasks…</>}</div>;
}

export function FamilyTab({ slug, profile, ticket, tickets, planTasks, onOpenTicket, onError, onMarkDone, onAddMore }: {
  slug: string;
  /** The board: its model, Main ticket model and effort fill in what a ticket leaves unset. */
  profile: Profile;
  ticket: Ticket;
  tickets: Ticket[];
  /** Children of the opened ticket (a main ticket's plan controls show when it has any). */
  /** The tasks its plan runs (tasksUnder): the plan line counts these. */
  planTasks: Ticket[];
  onOpenTicket: (id: string) => void;
  onError: (m: string) => void;
  onMarkDone?: () => void;
  onAddMore: () => void;
}) {
  // Its own feature: a sub-feature is one row here, and opened it shows its own tasks.
  const rows = useMemo(() => newestFirst(featureRows(tickets, ticket.id)), [tickets, ticket.id]);
  const kids = useMemo(() => childrenByParent(tickets), [tickets]);
  const top = rows[0]?.ticket;
  const rate = usePlanRate();
  const feature = useFeatureStatus(slug, ticket, tickets);
  // The first answer decides what stands above the list, so the whole tab waits for it; drawn once, the list stays.
  const here = `${slug}/${ticket.id}`;
  const [lateFor, setLateFor] = useState<string | null>(null);
  const drawnFor = useRef<string | null>(null);
  const waiting = !feature.status && !feature.loaded && lateFor !== here && drawnFor.current !== here;
  useEffect(() => {
    if (!waiting) {
      drawnFor.current = here;
      return;
    }
    const t = setTimeout(() => setLateFor(here), STATUS_WAIT_MS);
    return () => clearTimeout(t);
  }, [waiting, here]);
  // Reload the server's view (costs, summaries) when any ticket of the family changes.
  const key = rows.map((r) => `${r.ticket.id}:${r.ticket.updatedAt}`).join("|");
  const [view, setView] = useState<Map<string, FamilyViewRow>>(new Map());
  const [loaded, setLoaded] = useState(false);
  const { section, saved, offset, remember } = useTaskReturn(slug, ticket.id, loaded && feature.loaded && !!top);
  useEffect(() => {
    let live = true;
    api.familyView(slug, ticket.id).then((v) => {
      if (live) setView(new Map(v.map((r) => [r.id, r])));
    }, () => {}).finally(() => {
      if (live) setLoaded(true);
    });
    return () => {
      live = false;
    };
  }, [slug, ticket.id, key]);
  // With no model or effort on the board, runs use Claude Code's own defaults: name them instead of "Default model".
  const [claude, setClaude] = useState<ClaudeDefaults | null>(null);
  useEffect(() => {
    if (!profile.model || !profile.effort) api.claudeDefaults(slug).then(setClaude, () => {});
  }, [slug, profile.model, profile.effort]);
  const providers = useProviders();
  const { mates } = useTeammates(slug);
  const runLabel = (t: Ticket) => {
    const provider = ticketProvider(t, profile);
    const info = providerInfo(providers, provider);
    const who = t.desk?.who ?? t.teammate;
    const mate = mates?.teammates.find(m => m.name === who && m.runsOn.ai === provider);
    const run = resolveRun({ ...t, provider }, profile, claude, info?.models,
      mate && { ...mate.runsOn, custom: !mate.aiOf });
    const model = run.model || defaultAiModel(info);
    return runText(run, model && (provider !== "claude" || !run.model) ? aiModelLabel(provider, model, info) : undefined);
  };
  const stateOf = (t: Ticket): FamilyState => familyState(t, view.get(t.id)?.needsYou ?? (!!t.attention && t.attention.kind !== "review"));
  // Folded: groups whose children are all settled, unless the user opened them (and the one holding the opened ticket).
  const [open, setOpen] = useState<Record<string, boolean>>(saved?.open ?? {});
  const [preview, setPeek] = useState<{ id: string; offset: number; button: HTMLButtonElement } | null>(null);
  const peek = preview?.id;
  // Tasks whose plan is unfolded under their row (kept while the tab stays open).
  const [planOpen, setPlanOpen] = useState<Record<string, boolean>>(saved?.planOpen ?? {});
  // The Done fold: the user's open/fold for the opened ticket, else it follows that ticket (open when it is a finished
  // task, so a jump to it lands on its row); donePage: finished rows drawn.
  const [doneChoice, setDoneChoice] = useState<{ id: string; open: boolean } | null>(saved ? { id: ticket.id, open: saved.done } : null);
  const [donePage, setDonePage] = useState(saved?.shown ?? DONE_PAGE);
  const [gathering, setGathering] = useState(false);
  type Report = { id: string; text?: string; error?: string };
  const [report, setReport] = useState<Report | null>(null);
  const peeked = peek ? rows.find((r) => r.ticket.id === peek) : undefined;
  useLayoutEffect(() => setReport(null), [slug, ticket.id, peeked?.ticket.id]);
  const phone = usePhone();

  const result = peek ? view.get(peek) : undefined;
  const previewBox = useRef<HTMLDivElement>(null);
  const closePreview = () => {
    setPeek(null);
    if (!preview?.button.isConnected) return;
    const panel = section.current!.parentElement!;
    panel.scrollTop += offset(preview.button) - preview.offset;
    preview.button.focus({ preventScroll: true });
  };
  useLayer(closePreview, { active: !phone && !!peeked, escapeOnly: true });
  useLayoutEffect(() => {
    if (phone || !previewBox.current || !preview?.button.isConnected) return;
    const panel = section.current!.parentElement!;
    const overflow = previewBox.current.getBoundingClientRect().bottom - panel.getBoundingClientRect().bottom;
    panel.scrollTop += Math.min(offset(preview.button), Math.max(0, overflow));
  }, [preview, phone, result?.summary, result?.report]);

  const below = (id: string): Ticket[] => (kids.get(id) ?? []).flatMap((c) => [c.ticket, ...(c.ticket.main ? [] : below(c.ticket.id))]);
  const [acting, setActing] = useState<string | null>(null);
  // "Make it its own work" asks first: it can't be undone from here.
  const [ownWork, setOwnWork] = useState<Ticket | null>(null);
  if (!top) return null;
  if (waiting) return <section ref={section} className="family-tab" aria-busy><TasksWait /></section>;
  const act = (id: string, p: Promise<unknown>, done?: string) => {
    setActing(id);
    p.then(() => done && toast(done), (e) => onError((e as Error).message)).finally(() => setActing(null));
  };
  const path = new Set<string>();
  {
    const at = rows.findIndex((r) => r.ticket.id === ticket.id);
    const seen: FamilyRow<Ticket>[] = [];
    for (const r of rows.slice(0, at)) seen[r.depth] = r;
    seen.slice(0, rows[at]?.depth ?? 0).forEach((r) => r && path.add(r.ticket.id));
  }
  const isOpen = (r: FamilyRow<Ticket>) => {
    if (open[r.ticket.id] !== undefined) return open[r.ticket.id];
    if (r.depth === 0 || path.has(r.ticket.id)) return true;
    const inside = below(r.ticket.id);
    return !inside.length || !inside.every((k) => settled(stateOf(k)));
  };
  /** A row's state word: a group's or sub-feature's sums up what is inside it. */
  const rowState = (r: FamilyRow<Ticket>): FamilyState => {
    const st = stateOf(r.ticket);
    if (subRow(r)) return subFeatureState(tickets, r.ticket.id, st);
    if (!(holds(r, kids) && r.depth > 0)) return st;
    const inside = below(r.ticket.id);
    return inside.every((k) => settled(stateOf(k))) ? "done" : inside.some((k) => stateOf(k) === "needs_you") ? "needs_you" : inside.some((k) => stateOf(k) === "in_review") ? "in_review" : "working";
  };
  // Finished tasks fold into one "Done · N" row at the end (a big feature drew hundreds of them on every update);
  // what still runs, waits, failed or needs you keeps its place. A unit is a top-level row with everything under it.
  const units: FamilyRow<Ticket>[][] = [];
  for (const r of rows.slice(1)) {
    if (r.depth <= 1 || !units.length) units.push([r]);
    else units.at(-1)!.push(r);
  }
  // A problem a test found counts as finished once the board no longer lists it as broken (repaired).
  const settledOk = (s: FamilyState, t: Ticket) => s === "done" || s === "passed" || (s === "problem" && feature.repaired.has(t.id));
  const finished = (u: FamilyRow<Ticket>[]) => {
    const r = u[0];
    // A ticket that holds others is finished only when it is too (a group or sub-feature is its contents).
    return settledOk(rowState(r), r.ticket) && (subRow(r) || r.ticket.kind === "group" || r.ticket.kind === "round" || settledOk(stateOf(r.ticket), r.ticket));
  };
  const openUnits = units.filter((u) => !finished(u));
  const doneUnits = units.filter(finished);
  /** One finished task under "Done · N": its row is the title and one grey line, and its plan is in its preview. */
  const isDoneTask = (r: FamilyRow<Ticket>) => !holds(r, kids) && !subRow(r) && settledOk(rowState(r), r.ticket) && doneUnits.some((u) => u.includes(r));
  // The opened ticket is a finished task: the fold opens, and its page reaches it.
  const meAt = doneUnits.findIndex((u) => u.some((r) => r.ticket.id === ticket.id));
  const doneIsOpen = doneChoice?.id === ticket.id ? doneChoice.open : meAt >= 0;
  const doneShown = Math.max(donePage, meAt + 1);
  // Groups whose rows are all settled fold to one row (isOpen); open units and the Done list are whole subtrees.
  const unfolded = (list: FamilyRow<Ticket>[]) => {
    const out: FamilyRow<Ticket>[] = [];
    let hideBelow: number | null = null;
    for (const r of list) {
      if (hideBelow !== null && r.depth > hideBelow) continue;
      hideBelow = null;
      out.push(r);
      if (holds(r, kids) && r.depth > 0 && !isOpen(r)) hideBelow = r.depth;
    }
    return out;
  };
  // The feature's own row shows only when a ticket inside it is open (a group): on its own tab the head says it all.
  const own = top.id === ticket.id;
  const shown = unfolded([...(own ? [] : [rows[0]]), ...needsFirst(openUnits.flat(), rowState)]);
  const hasPlan = runsTasks(ticket) && planTasks.length > 0;
  const shownDone = doneIsOpen ? unfolded(doneUnits.slice(0, doneShown).flat()) : [];
  // Plan % of the 5-hour window: a ticket's own number where the board has it, else its cost at the recent rate (the
  // family view rows carry dollars only); 0 while neither is known.
  const used = (t: Ticket) => planOf(t.planUsed, "fiveHour") ?? usdToPlanPct(view.get(t.id)?.costUsd ?? 0, rate) ?? 0;
  const known = rate !== null || rows.some((r) => planOf(r.ticket.planUsed, "fiveHour") !== null);
  const total = planOf(top?.familyCard?.plan, "fiveHour") ?? (known ? rows.reduce((n, r) => n + used(r.ticket), 0) : null);
  const cost = (r: FamilyRow<Ticket>) => {
    const own = used(r.ticket);
    if (r.depth === 0 || !holds(r, kids) || isOpen(r)) return own;
    return below(r.ticket.id).reduce((n, k) => n + used(k), own);
  };
  const groupOf = (id: string) => {
    const at = rows.findIndex((r) => r.ticket.id === id);
    return rows.slice(0, at).findLast((r) => r.depth === 1 && r.depth < rows[at].depth)?.ticket.title ?? null;
  };
  const readReport = async (t: Ticket) => {
    // Each open owns a new request, even when the same task is reopened.
    const request = { id: t.id };
    setReport(request);
    try {
      const text = await api.outputText(slug, t.id, "report.md");
      setReport(current => current === request ? { ...request, text } : current);
    } catch (e) {
      const error = e instanceof Error && e.message.startsWith("404")
        ? "This report could not be found." : "Couldn’t load this report.";
      setReport(current => current === request ? { ...request, error } : current);
    }
  };
  // The tasks every count uses (featureTasks): a group's line counts only these, not the groups nested in it.
  const taskIds = new Set(featureTasks(rows).map((t) => t.id));
  // The Done fold counts its tasks too (not its rows: a finished group is one row holding several tasks).
  const doneTasks = doneUnits.reduce((n, u) => n + u.filter((r) => taskIds.has(r.ticket.id)).length, 0);
  const openTask = (id: string, rowOffset: number) => {
    const ancestors: FamilyRow<Ticket>[] = [];
    for (const r of rows) {
      ancestors.length = r.depth;
      if (r.ticket.id === id) break;
      ancestors.push(r);
    }
    const expanded = { ...open };
    for (const r of ancestors.slice(1)) expanded[r.ticket.id] = true;
    remember({ row: id, group: ancestors.at(-1)?.ticket.id, offset: rowOffset,
      open: expanded, planOpen, done: doneIsOpen, shown: doneShown });
    onOpenTicket(id);
  };
  // A finished task's row has no plan line: its plan, with the step times, is here.
  const donePlan = peeked && isDoneTask(peeked) ? result?.runPlan ?? peeked.ticket.runPlan ?? null : null;
  const summary = preview && peeked && (
    <div ref={previewBox} className="ft-peek" id={`ft-preview-${peek}`}>
      <div className="muted small">
        {[groupOf(peeked.ticket.id), runLabel(peeked.ticket),
          result?.finishedAt ? `finished ${timeAgo(result.finishedAt)}` : peeked.ticket.running ? "working now" : columnLabel(peeked.ticket.status)].filter(Boolean).join(" · ")}
      </div>
      {result?.summary ? <div className="ft-peek-sum"><Markdown text={result.summary} /></div> : <p className="muted small">No result yet.</p>}
      {!!donePlan?.items.length && (
        <div className="ft-peek-plan">
          <div className="muted small">Plan · {planFoot(donePlan)}</div>
          <PlanSteps plan={donePlan} live={false} className="ft-plan-list" tools={result?.runTools ?? peeked.ticket.runTools} endedAt={peeked.ticket.runEndedAt} />
        </div>
      )}
      <div className="ft-peek-btns">
        {peeked.ticket.id !== ticket.id && <button className="btn small" onClick={() => {
          const open = () => openTask(peeked.ticket.id, preview.offset);
          if (!phone) return open();
          // Save the return position on Tasks after the sheet entry has popped.
          setPeek(null);
          afterBackSteps(open);
        }}>Open ticket</button>}
        {result?.report && <button className="btn small" onClick={e => { e.currentTarget.focus(); void readReport(peeked.ticket); }}>Read report</button>}
        {!phone && <button className="btn small ft-peek-close" onClick={closePreview}>Close</button>}
      </div>
    </div>
  );
  /** The unfinished tasks a waiting one waits for. */
  const tasksBefore = (t: Ticket): Ticket[] =>
    dependencies(t, (kids.get(parentLink(t)?.id ?? "") ?? []).map((k) => k.ticket))
      .filter((d) => typeof d !== "string")
      .filter((d) => { const row = rows.find((x) => x.ticket.id === d.id); return row && !settled(rowState(row)); });
  const treeRow = (r: FamilyRow<Ticket>) => {
    const t = r.ticket;
    const group = holds(r, kids) && r.depth > 0;
    const inside = group ? below(t.id) : [];
    const groupState = rowState(r);
    const owner = deskWho(t, ticketProvider(t, profile));
    const v = view.get(t.id);
    const doneTask = isDoneTask(r);
    const before = groupState === "waiting" ? tasksBefore(t) : [];
    const took = doneTask ? ranFor({ ...t, runTools: v?.runTools ?? t.runTools }) : null;
    const share = v && cost(r) > 0 ? <span className="ft-cost" title="Share of your 5-hour window">{planPct(cost(r))}</span> : null;
    // "Fix · 7m · 0.7%": what the "Done" heading doesn't say. A test's result (Passed, Found a problem) keeps its words.
    const doneFacts = [t.kind ? KIND_WORDS[t.kind] : null, groupState === "done" ? null : shownState(groupState),
      took === null ? null : <span title="How long it took">{stepDuration(took)}</span>, share].filter((x) => x !== null && x !== undefined);
    return (
      <li key={t.id} data-task-id={t.id} aria-current={t.id === ticket.id ? "true" : undefined}
        className={`ft-row${group ? " group" : ""}${t.id === ticket.id ? " me" : ""}${peek === t.id ? " peeked" : ""}`}
        style={{ paddingLeft: `calc(var(--sp-3) + ${own ? r.depth - 1 : r.depth} * var(--sp-5))` }}>
        {holds(r, kids) && r.depth > 0 ? (
          <button type="button" className="ft-chev" aria-label={`${isOpen(r) ? "Fold" : "Unfold"} ${t.title}`} aria-expanded={isOpen(r)}
            onClick={() => setOpen((o) => ({ ...o, [t.id]: !isOpen(r) }))}>
            {isOpen(r) ? <ChevronDownIcon size={12} /> : <ChevronRightIcon size={12} />}
          </button>
        ) : <span className="ft-chev none" aria-hidden>{holds(r, kids) && <ChevronDownIcon size={12} />}</span>}
        <span className="ft-face" aria-hidden><ChatTeammate.Provider value={owner ? { handle: owner, name: owner } : null}><ClaudeFace mood={familyMood(groupState)} size={24} /></ChatTeammate.Provider></span>
        {/* The title and its line open a short summary of the task (keyboard: Tab, then Enter). */}
        <div className="ft-body">
        <button type="button" className="ft-open" aria-haspopup={phone ? "dialog" : undefined}
          aria-controls={peek === t.id ? `ft-preview-${t.id}` : undefined}
          onClick={(e) => {
            if (peek === t.id) return closePreview();
            const button = e.currentTarget;
            button.focus({ preventScroll: true });
            setPeek({ id: t.id, offset: offset(button), button });
          }} aria-expanded={peek === t.id} title={before.length ? `${t.title}\nAfter: ${before.map((b) => b.title).join(", ")}` : t.title}>
          <span className="ft-title">{subRow(r) && <span className="part-chip ft-sub">Sub-feature</span>}{t.title}</span>
          {doneTask ? doneFacts.length > 0 && (
            <span className="ft-meta ft-done-facts">{doneFacts.map((x, i) => <Fragment key={i}>{i > 0 && " · "}{x}</Fragment>)}</span>
          ) : <span className="ft-meta">
            {subRow(r)
              ? <span className="ft-sum">{plural(featureTasks(featureRows(tickets, t.id)).length, "task")}</span>
              : group
              ? <span className="ft-sum">{groupSummary(inside.filter((k) => taskIds.has(k.id)).map((k) => ({ kind: k.kind, state: stateOf(k) })))}</span>
              : <span className="ft-model">{[t.kind ? KIND_WORDS[t.kind] : null, runLabel(t)].filter(Boolean).join(" · ")}</span>}
            <span className={`ft-st ${STATE_CLASS[groupState]}${before.length === 1 ? " after" : ""}`}>{before.length ? afterWords(before) : shownState(groupState, group && !subRow(r) ? undefined : t)}</span>
            {share}
          </span>}
        </button>
        {!phone && peek === t.id && summary}
        {/* Its plan's line sits outside the title button: it is its own button that unfolds the plan under the row. */}
        {!group && !subRow(r) && !doneTask && <RowPlan t={t} v={v} open={!!planOpen[t.id]} onToggle={() => setPlanOpen((o) => ({ ...o, [t.id]: !o[t.id] }))} />}
        </div>
        {r.depth > 0 && (subRow(r) || t.tool || hideableCard(t)) && (
          <span className="ft-actions">
            {subRow(r) ? (
              <button className="mini-link" onClick={(e) => openTask(t.id, offset(e.currentTarget.closest("li")!.querySelector(".ft-open")!))} title={`Open ${t.title}: its own chat and tasks`}>Open</button>
            ) : (
              // A task has no card unless it is shown; a card gathered into this feature has one unless it is hidden.
              <TaskMenu title={t.title} shown={t.tool ? !!t.showOnBoard : t.showOnBoard !== false} busy={acting === t.id}
                showHint={!t.tool ? "Hidden, it stays in this list with its chat and history" : "Its own card; its questions still come to this chat"}
                onShow={(on) => act(t.id, api.setShowOnBoard(slug, t.id, on), on ? `${t.title} now has its card on the board` : `${t.title} is hidden from the board`)}
                ownWork={t.tool ? {
                  hint: `Its own card, chat and tasks, still part of ${rows[0]?.ticket.title ?? "this feature"}`,
                  off: t.running ? "Wait until it stops working" : undefined, run: () => setOwnWork(t),
                } : undefined} />
            )}
          </span>
        )}
      </li>
    );
  };
  return (
    <section ref={section} className="family-tab">
      {feature.status && <StatusBlock slug={slug} ticket={ticket} tickets={tickets} status={feature.status} onChanged={feature.reload} onOpenTicket={onOpenTicket}
        plan={hasPlan ? { tasks: planTasks, onError, onMarkDone, onAddMore } : undefined} />}
      {hasPlan && !feature.status && (
        <PlanControls slug={slug} ticket={ticket} tasks={planTasks} onOpenTicket={onOpenTicket} onError={onError} onMarkDone={onMarkDone} onAddMore={onAddMore} />
      )}
      <div className="family-tab-head">
        <b>Tasks</b>
        {/* Counts the tasks like the status's "N of M done" and the tab badge (featureTasks). */}
        <span className="muted small" title="How much of your 5-hour window the feature used, every window added up">{plural(taskIds.size, "task")}{total !== null ? ` · ${planPct(total)} of 5-hour window` : ""}</span>
        <button className="mini-link" onClick={() => copyText(familyText(rows), "Task list copied")}
          title="Copy the tasks as a list, for example to ask your teammate to summarise this piece of work">Copy list</button>
        <button className="mini-link" onClick={() => setGathering(true)} title={`Bring tickets you already made into "${top.title}"`}>Add tickets…</button>
      </div>
      <ul className="family-tab-tree" aria-label="Tasks">
        {shown.map(treeRow)}
        {doneUnits.length > 0 && (
          <li className="ft-done-li">
            <button type="button" aria-expanded={doneIsOpen} className="ft-row ft-done-fold"
              onClick={() => setDoneChoice({ id: ticket.id, open: !doneIsOpen })} title={doneIsOpen ? "Fold the finished tasks" : "Show the finished tasks"}>
              Done · {doneTasks} <ChevronRightIcon size={12} className="ft-done-chev" aria-hidden />
            </button>
          </li>
        )}
        {shownDone.map(treeRow)}
        {doneIsOpen && doneUnits.length > doneShown && (
          <li className="ft-done-li">
            <button type="button" className="show-more-row" onClick={() => setDonePage(doneShown + DONE_PAGE)}>
              Show {Math.min(DONE_PAGE, doneUnits.length - doneShown)} more <span className="muted">· {doneUnits.length - doneShown} left</span>
            </button>
          </li>
        )}
      </ul>
      {ownWork && (
        <ConfirmDialog title={`Make "${ownWork.title}" its own work?`} confirmLabel="Make it its own work" busyLabel="Making it its own work…" tone="primary"
          onCancel={() => setOwnWork(null)}
          onConfirm={async () => {
            await api.makeOwnWork(slug, ownWork.id);
            toast(`${ownWork.title} is now its own work`);
            setOwnWork(null);
          }}>
          <p>It gets its own card, chat and tasks, and stays part of {rows[0]?.ticket.title ?? "this feature"}. This can't be undone from the Tasks tab.</p>
        </ConfirmDialog>
      )}
      {phone && peeked && (
        <Modal title={peeked.ticket.title} onClose={closePreview} onKeys={e => {
          // On phones Modal starts on the dialog itself, before its first Tab stop.
          if (e.target !== e.currentTarget || e.key !== "Tab" || !e.shiftKey) return;
          e.preventDefault();
          const buttons = e.currentTarget.querySelectorAll("button");
          buttons[buttons.length - 1]?.focus();
        }}>{summary}</Modal>
      )}
      {gathering && <GatherDialog slug={slug} top={top} tickets={tickets} onClose={() => setGathering(false)} onError={onError} />}
      {report && peeked && report.id === peeked.ticket.id && (
        <Modal title={`Report: ${peeked.ticket.title}`} wide onClose={() => setReport(null)}>
          <div className="form ft-report">
            {report.error ? (
              <>
                <div role="alert">{report.error}</div>
                <button className="btn" onClick={e => {
                  e.currentTarget.closest<HTMLElement>('[role="dialog"]')?.focus();
                  void readReport(peeked.ticket);
                }}>Retry</button>
              </>
            ) : report.text === undefined ? (
              <div role="status">Loading report…</div>
            ) : <Markdown text={report.text} wholeLinks />}
          </div>
        </Modal>
      )}
    </section>
  );
}

/** How many levels a ticket's own tickets go down below it (0: none). */
function subtreeDepths(tickets: Ticket[], id: string): FamilyRow<Ticket>[] {
  const rows = familyOf(tickets, id);
  const at = rows.findIndex((r) => r.ticket.id === id);
  const out: FamilyRow<Ticket>[] = [];
  for (let i = at + 1; i < rows.length && rows[i].depth > rows[at].depth; i++) out.push({ ...rows[i], depth: rows[i].depth - rows[at].depth });
  return out;
}

/** Gather tickets into a feature: search, pick, choose a group for each, then link them all at once. */
export function GatherDialog({ slug, top, tickets, onClose, onError }: {
  slug: string; top: Ticket; tickets: Ticket[]; onClose: () => void; onError: (m: string) => void;
}) {
  const [q, setQ] = useState(() => [...matchWords(top.title)].join(" "));
  const inFamily = useMemo(() => new Set(familyOf(tickets, top.id).map((r) => r.ticket.id)), [tickets, top.id]);
  const groups = useMemo(() => groupsOf(tickets, top.id), [tickets, top.id]);
  const [picked, setPicked] = useState<Record<string, string>>({});
  const [newGroup, setNewGroup] = useState("");
  const [busy, setBusy] = useState(false);
  const options = useMemo(() => {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    return tickets
      .filter((t) => !inFamily.has(t.id))
      .map((t) => ({ t, hits: words.filter((w) => t.title.toLowerCase().includes(w) || t.id === w).length }))
      .filter((x) => !words.length || x.hits > 0)
      .sort((a, b) => b.hits - a.hits || b.t.updatedAt.localeCompare(a.t.updatedAt))
      .slice(0, 40)
      .map((x) => x.t);
  }, [q, tickets, inFamily]);
  const chosen = Object.keys(picked);
  const usesNew = Object.values(picked).includes("new");
  // Their own tickets that would sit deeper than level 2 move up beside them: say so before Add.
  const moving = chosen.flatMap((id) => {
    const level = picked[id] ? 2 : 1;
    return subtreeDepths(tickets, id).filter((r) => level + r.depth > MAX_LEVEL).map((r) => r.ticket.title);
  });
  const gather = async () => {
    setBusy(true);
    try {
      const r = await api.gather(slug, top.id, chosen.map((id) => ({ id, group: picked[id] || null })), usesNew ? newGroup.trim() || "New group" : null);
      toast(`Added ${r.gathered.length} ticket${r.gathered.length === 1 ? "" : "s"} to ${top.title}${r.skipped.length ? `; ${r.skipped.length} skipped: ${r.skipped.map((s) => s.reason).join("; ")}` : ""}.`);
      onClose();
    } catch (e) {
      onError(`Couldn't add the tickets: ${(e as Error).message}`);
      setBusy(false);
    }
  };
  return (
    <Modal title={`Add tickets to ${top.title}`} wide onClose={onClose} guard={chosen.length > 0 && !busy} guardKind="changes">
      <div className="gather">
        <input className="gather-search" role="searchbox" autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder="Find tickets…" aria-label="Find tickets to add" />
        <div className="gather-list">
          {options.map((t) => (
            <label key={t.id} className="gather-row">
              <input type="checkbox" checked={t.id in picked} onChange={(e) => setPicked((p) => {
                const next = { ...p };
                if (e.target.checked) next[t.id] = "";
                else delete next[t.id];
                return next;
              })} />
              <span className="gather-title" title={t.title}>{t.title}</span>
              <span className={`gather-col st-${t.status}`}>{columnLabel(t.status)}</span>
              <select value={picked[t.id] ?? ""} disabled={!(t.id in picked)} aria-label={`Group for ${t.title}`}
                onChange={(e) => setPicked((p) => ({ ...p, [t.id]: e.target.value }))}>
                <option value="">No group</option>
                {groups.map((g) => <option key={g.id} value={g.id}>{g.title}</option>)}
                <option value="new">New group</option>
              </select>
            </label>
          ))}
          {!options.length && <p className="muted small gather-empty">No matching tickets outside this feature.</p>}
        </div>
        {usesNew && (
          <label className="gather-new">New group's name <input value={newGroup} onChange={(e) => setNewGroup(e.target.value)} placeholder="e.g. Fixes" /></label>
        )}
        <p className="hint muted small">
          Picked tickets keep their chats, work and changes, and tickets still running keep running. They move under {top.title}, grouped as shown.
        </p>
        {moving.length > 0 && (
          <p className="gather-warn small" role="status">
            {moving.length} of their own ticket{moving.length === 1 ? "" : "s"} ({moving.slice(0, 4).join(", ")}{moving.length > 4 ? ", …" : ""}) move up beside {moving.length === 1 ? "its parent" : "their parents"}, so the feature stays at most 2 levels deep.
          </p>
        )}
        <div className="form-actions">
          <ModalCancel className="btn" />
          <button className="btn primary" disabled={!chosen.length || busy} onClick={() => void gather()}>
            {busy ? "Adding…" : `Add ${chosen.length} ticket${chosen.length === 1 ? "" : "s"}`}
          </button>
        </div>
      </div>
    </Modal>
  );
}
