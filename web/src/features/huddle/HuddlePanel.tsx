import { Fragment, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import {
  api, type HandIn, type Huddle, type HuddleLearning, type HuddleMessage, type HuddleMode, type HuddleParticipant, type HuddlePreset, type Level, type SquadDraft,
  type SquadProposal, type TeammateProposal, type Ticket,
} from "../../lib/api";
import { Modal } from "../../components/Modal";
import { SquadCardView, SquadSavedView, useSquadSave } from "../team/SquadCard";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { draftKey, formKey } from "../../lib/drafts";
import {
  BIG_CONTEXT_TOKENS, contextText, MODE_LABEL, modeLabel, huddleCost, idleFor, isForYou, members, mentionCandidates, mentionQuery, participantActivity, sourceLabel, untaggedHint,
  type HuddleState,
  huddleIdle, keepHuddleOpen, keptOpenAt, useHuddleIdleTick,
} from "./huddle";
import { DEFAULT_MAX, draftError, RosterEditor, rosterDraft, usePresets, type RosterDraft } from "./HuddleRoster";
import { StartHuddle } from "./HuddleStart";
import { autoGrow } from "../../lib/autoGrow";
import { reducedMotion } from "../../lib/motion";
import { limitText, planPct } from "../../lib/plan";
import { usePlanRate } from "../../hooks/usePlanTotals";
import {
  applyTemplate, brakeHeadline, BRIEF_MAX, handInLine, rosterNoise, budgetRaise, budgetSentence, budgetShort, onPlanText, BUDGET_STEPS, clampSideWidth, huddlePlan, memberPlan, stepLabel, clause, closeCountdown, DEFAULT_BUDGET, handInGroups, handInStatus, participantRole, POST_MAX, SIDE_DEFAULT, stoppedWhenDone,
} from "./huddleText";
import { ChevronDownIcon, ChevronRightIcon, CloseIcon, MoreIcon, HuddleIcon, CapIcon, WarnIcon, StopIcon } from "../../components/icons";
import { KeyHint } from "../../components/KeyHint";
import { useLayer } from "../../lib/layers";
import { Select } from "../../components/Select";
import { fullTime } from "../../lib/time";
import { useNow } from "../../hooks/useNow";
import { roundLabel } from "./HuddleRounds";
import { SessionPanel } from "./HuddleSession";
import { HeaderMenu, type MenuItem } from "../../app/HeaderMenu";
import { MoreSheet } from "../../app/PhoneNav";
import { usePhone } from "../../hooks/usePhone";
import { Markdown } from "../chat/Transcript";
import { usePersistentState } from "../../hooks/usePersistentState";
import { TapTip } from "../../components/TapTip";
import type { HuddleSeed, TeamRequest } from "../team/Team";
import { TeammateProposalView } from "../team/TeammateCard";
import { useTeammateGallery } from "../team/useTeammateGallery";
import { savedText } from "../team/teammateText";
import { HelperFace } from "../helper/HelperFace";
import { participantMood } from "../avatar/avatarMood";
import { enterSends } from "../../lib/enterSends";
import { FaceStrip, HuddleTable, lastSaid, NeedsLook, SeatFace, SeatSheet, TABLE_MIN_W, useSeatAccounts, useSeats, useWidth } from "./HuddleTable";
import { FilterBar, ThreadsView, TimelineView, ViewPick, ViewTabs } from "./HuddleViews";
import { readPosition, readView, saveView, showsPerson, type HuddleView } from "./huddleViewData";
import { aiBylines, aiName, aiNote, aiSplit, seatChoiceText } from "./runningSeatText";
import { useProviders } from "../../hooks/useProviders";

const clock = (iso: string) => {
  const d = new Date(iso);
  const sameDay = d.toDateString() === new Date().toDateString();
  return d.toLocaleString(undefined, sameDay ? { hour: "2-digit", minute: "2-digit" } : { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
};
const STATE_LABEL = { live: "● Live", stopped: "■ Stopped", closed: "Closed" } as const;
const STOP_AGENTS_TIP = "Stops the teammates in this huddle only. Work at the ticket's desk keeps going.";
/** The budget step a single Resume button adds (the dock's unfolded part offers every step). */
const BUDGET_STEP = 10;

/** The new budget after a raise, as the tooltip says it: "about 13% of your 5-hour window ($30)". */
const raisedTo = (max: number, add: number, rate: number | null) => limitText(Math.round((max + add) * 100) / 100, rate);

/**
 * Resume with more to spend: "About 2% more", "About 4% more", "About 9% more" (the $5, $10, $20 budget steps at the
 * recent rate; "+$5"… without window history); each button's tooltip says the new budget.
 */
function BudgetSteps({ spent, max, rate, onResume, primary }: { spent: number; max: number; rate: number | null; onResume: (add: number) => void; primary?: number }) {
  return (
    <span className="hd-steps" role="group" aria-label="Resume and let it use more">
      {BUDGET_STEPS.map((n) => (
        <button key={n} className={`btn small${n === primary ? " primary" : ""}`} onClick={() => onResume(budgetRaise(spent, max, n))}
          title={`Resume and raise the budget to ${raisedTo(max, budgetRaise(spent, max, n), rate)}`}>{stepLabel(n, rate)}</button>
      ))}
    </span>
  );
}

const SIDE_KEY = "ckanban.huddleSideWidth";

/**
 * Drag the line left of the huddle sidebar to widen it; double-click resets. One width for all huddles,
 * saved per browser and clamped on every render so the feed keeps FEED_MIN.
 */
function useSideWidth(bodyRef: RefObject<HTMLDivElement | null>) {
  const [pref, setPref] = useState(() => {
    try {
      return Number(localStorage.getItem(SIDE_KEY)) || SIDE_DEFAULT;
    } catch {
      return SIDE_DEFAULT;
    }
  });
  const [bodyWidth, setBodyWidth] = useState(0);
  const [dragging, setDragging] = useState(false);
  const width = clampSideWidth(pref, bodyWidth);
  const widthRef = useRef(width);
  widthRef.current = width;
  useEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setBodyWidth(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const persist = (w: number) => {
    try {
      localStorage.setItem(SIDE_KEY, String(w));
    } catch {}
  };
  const set = (w: number) => {
    const c = clampSideWidth(w, bodyRef.current?.clientWidth ?? 0);
    // Pointer-up and repeated keys can come before the re-render: save what was set, not the last rendered width.
    widthRef.current = c;
    setPref(c);
    return c;
  };
  const onPointerDown = (e: React.PointerEvent) => {
    e.preventDefault();
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
    setDragging(true);
  };
  const onPointerMove = (e: React.PointerEvent) => {
    const right = bodyRef.current?.getBoundingClientRect().right ?? 0;
    if (dragging) set(right - e.clientX);
  };
  const onPointerUp = () => {
    if (!dragging) return;
    setDragging(false);
    persist(widthRef.current);
  };
  const reset = () => persist(set(SIDE_DEFAULT));
  const onKeyDown = (e: React.KeyboardEvent) => {
    const step = e.shiftKey ? 120 : 40;
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      e.preventDefault();
      persist(set(widthRef.current + (e.key === "ArrowLeft" ? step : -step)));
    }
  };
  // No text selection from the double-click that resets.
  const onMouseDown = (e: React.MouseEvent) => e.preventDefault();
  return { width, bodyWidth, dragging, handle: { onPointerDown, onPointerMove, onPointerUp, onPointerCancel: onPointerUp, onDoubleClick: reset, onKeyDown, onMouseDown } };
}

/** The Huddle tab: the ticket's huddle (feed, roster, findings, composer), or a roster editor to start one. */
export function HuddlePanel({ slug, ticket, tickets, state, onError, onOpenChat, onOpenTicket, onOpenTeam, onSelect, onOpenOutput, seed = null }: {
  slug: string;
  ticket: Ticket;
  tickets: Ticket[];
  state: HuddleState;
  /** Show another of the ticket's huddles (an earlier round, read-only); null: the current one. */
  onSelect: (id: string | null) => void;
  /** Show a file of the ticket's outputs (a huddle's summary). */
  onOpenOutput: (name: string) => void;
  /** The Team tab's Start huddle: a roster to fill in (a new huddle, or + Add teammate on an open one); `n` changes per request. */
  seed?: { seed: HuddleSeed; n: number } | null;
  onError: (m: string) => void;
  /** The session viewer's link for @main (the ticket's own chat) and for invited tickets. */
  onOpenChat: () => void;
  onOpenTicket: (id: string) => void;
  /** Show a teammate in the Team side panel (a saved proposal's Open in Team). */
  onOpenTeam?: (r: TeamRequest) => void;
}) {
  // Starting a new huddle after the last one closed (the earlier rounds stay a click away).
  const [fresh, setFresh] = useState(false);
  const h = state.huddle;
  useEffect(() => setFresh(false), [h?.id]);
  // The current huddle is closed: Start huddle from the Team tab starts a new one.
  useEffect(() => {
    if (seed && state.latest?.status === "closed") setFresh(true);
  }, [seed?.n, state.latest?.id]);
  if (!state.loaded) return <div className="panel-scroll muted"><span className="spinner" /> Loading the huddle…</div>;
  if (state.error && !h) {
    return (
      <div className="panel-scroll">
        <div className="banner error inline" role="alert">Couldn't load the huddle: {state.error} <button className="link-btn" onClick={() => state.reload()}>Retry</button></div>
      </div>
    );
  }
  if (!h || fresh) {
    return <StartHuddle slug={slug} ticket={ticket} tickets={tickets} onError={onError} onBack={h ? () => setFresh(false) : undefined}
      onStarted={() => { onSelect(null); state.reload(); }} seed={seed} onOpenTeam={onOpenTeam} />;
  }
  return <HuddleRoom slug={slug} ticket={ticket} tickets={tickets} huddle={h} state={state} onError={onError} onNew={() => setFresh(true)}
    onOpenChat={onOpenChat} onOpenTicket={onOpenTicket} onOpenTeam={onOpenTeam} onSelect={onSelect} onOpenOutput={onOpenOutput} seed={seed} />;
}

function HuddleRoom({ slug, ticket, tickets, huddle: h, state, onError, onNew, onOpenChat, onOpenTicket, onOpenTeam, onSelect, onOpenOutput, seed }: {
  slug: string;
  ticket: Ticket;
  tickets: Ticket[];
  huddle: Huddle;
  state: HuddleState;
  onError: (m: string) => void;
  onNew: () => void;
  onOpenChat: () => void;
  onOpenTicket: (id: string) => void;
  onOpenTeam?: (r: TeamRequest) => void;
  onSelect: (id: string | null) => void;
  onOpenOutput: (name: string) => void;
  seed: { seed: HuddleSeed; n: number } | null;
}) {
  const [confirm, setConfirm] = useState<"stop" | "close" | null>(null);
  // The participant whose session is open beside the feed; Message @handle pre-fills the composer (n: each press).
  const [viewing, setViewing] = useState<string | null>(null);
  const [prefill, setPrefill] = useState<{ handle: string; n: number } | null>(null);
  // Phone (≤720px): one pane at a time under a one-line bar; the bar's actions sit in a ⋯ sheet (or its invite/rounds lists).
  const phone = usePhone();
  const [pane, setPane] = useState<"chat" | "people" | "findings">("chat");
  const [askOpen, setAskOpen] = useState(false);
  const [sheet, setSheet] = useState<"actions" | "invite" | "rounds" | null>(null);
  useEffect(() => setViewing(null), [h.id]);
  // The face sheet of one seat (a tap on the table, the strip or Needs a look).
  const [seatOpen, setSeatOpen] = useState<string | null>(null);
  useEffect(() => setSeatOpen(null), [h.id]);
  const seats = useSeats(h, state.messages);
  const seatP = seatOpen ? h.participants.find((p) => p.handle === seatOpen) ?? null : null;
  // The view tabs (Chat, the default, Table, Threads, Timeline), remembered per huddle for the browser session.
  const [view, setView] = useState<HuddleView>(() => readView(h.id));
  useEffect(() => setView(readView(h.id)), [h.id]);
  const pickView = (v: HuddleView) => { setView(v); saveView(h.id, v); };
  // The person filter (the face sheet's "Show only their messages"): the chat dims the rest. A new huddle clears it.
  const [only, setOnly] = useState<string | null>(null);
  useEffect(() => setOnly(null), [h.id]);
  // A line in Threads or a dot in Timeline: back to Chat, scrolled to that message, which flashes for a moment.
  const [jumpTo, setJumpTo] = useState<{ id: string; seq: number; posted: boolean } | null>(null);
  const openInChat = (seq: number, posted = false) => {
    pickView("chat");
    setJumpTo({ id: h.id, seq, posted });
  };
  const onPosted = view === "table" ? (seq: number) => openInChat(seq, true) : undefined;
  // The POST can finish before the feed receives the message. Jump once when it arrives.
  const ready = jumpTo?.id === h.id && (state.messages.at(-1)?.seq ?? 0) >= jumpTo.seq ? jumpTo : null;
  useEffect(() => {
    if (!ready) return;
    const el = log.current?.querySelector<HTMLElement>(`[data-seq="${ready.seq}"]`);
    if (!el) return;
    // Its start, so a long message shows its first lines.
    el.scrollIntoView({ block: "start", behavior: ready.posted || reducedMotion() ? "auto" : "smooth" });
    el.classList.add("hd-flash");
    const t = setTimeout(() => el.classList.remove("hd-flash"), 1600);
    return () => { clearTimeout(t); el.classList.remove("hd-flash"); };
  }, [ready]);
  // Who spoke last, while the huddle is live and not all quiet: the face row marks them "speaking".
  const speaking = h.status === "live" && !h.quiet ? lastSaid(state.messages)?.from ?? null : null;
  // The Table tab draws narrower seats when the feed is narrow (a session open beside it, a phone).
  const feedRef = useRef<HTMLDivElement>(null);
  const feedW = useWidth(feedRef);
  const [everyone, setEveryone] = useState(false);
  const viewable = members(h);
  const viewed = viewable.find((p) => p.handle === viewing) ?? null;
  const stepViewing = (delta: 1 | -1) => {
    const i = viewable.findIndex((p) => p.handle === viewing);
    const next = viewable[(i + delta + viewable.length) % viewable.length];
    if (next) setViewing(next.handle);
  };
  const [adding, setAdding] = useState(false);
  // Start huddle with @x from the Team tab while this huddle is open: add @x to it instead.
  const addSeed = seed && "preset" in seed.seed ? seed.seed.preset : null;
  useEffect(() => {
    if (!seed || h.status === "closed") return;
    if ("preset" in seed.seed) setAdding(true);
    else onError("This ticket already has an open huddle. Close it to start one from a squad.");
  }, [seed?.n]);
  const log = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const side = useSideWidth(body);
  // Only proposed teammates and squads wait here: lessons go to the board's pile and show in Team, Learned once they come back.
  const learnings = (h.learnings ?? []).filter((l) => l.status !== "discarded" && (!!l.teammate || !!l.squad));
  // "Save as squad…": Claude writes this huddle up as a generic squad, shown as a squad card in a dialog.
  const [savingSquad, setSavingSquad] = useState(false);
  const squadable = members(h).some((p) => p.kind === "agent");
  const pending = learnings.filter((l) => l.status === "pending");
  // The learnings drawer: closed by default, open/closed remembered per huddle.
  const [learningsOpen, setLearningsOpen] = usePersistentState(formKey(slug, ticket.id, `huddle-learnings-${h.id}`), () => false, (v) => !v, (v) => typeof v === "boolean");
  const showLearnings = learningsOpen && learnings.length > 0;
  const now = useNow();
  const closed = h.status === "closed";
  const run = (p: Promise<unknown>) => p.catch((e) => onError((e as Error).message));
  const count = viewable.length;
  const working = viewable.filter((p) => p.status === "working").length;
  const finished = viewable.filter((p) => p.status === "done").length;
  const spent = huddleCost(h);
  const max = h.maxCostUsd ?? DEFAULT_BUDGET;
  // Plan % of the 5-hour window: what it used and its budget (dollars underneath; dollars only beside the budget).
  const plan = huddlePlan(h, spent, max, usePlanRate());
  const overBudget = spent >= max;
  const brake = h.status === "stopped" && h.stopReason ? h.stopReason : null;
  // Out of budget after the work was finished: Close is the next step, not more budget.
  const doneStop = stoppedWhenDone(h);
  const quiet = h.status === "live" && !!h.quiet;
  // Quiet for hours: it asks "Finished?" (and the header stops counting it as live) until Keep open or new activity.
  useHuddleIdleTick();
  const idle = huddleIdle(h, now, keptOpenAt(h.id));
  // Messages that tag you (the pending learnings count in forYou too, but have their own section).
  const forYou = closed ? 0 : (h.forYou ?? 0) - (h.learningsPending ?? 0);
  const invitable = tickets.filter((t) => !h.participants.some((p) => p.ticketId === t.id));
  const handles = h.participants.map((p) => p.handle).concat("all");
  const resume = (add?: number) => run(api.huddleAction(slug, h.id, "resume", add));
  const openFindings = h.findings.filter((f) => f.status === "open").length;
  // Close needs no confirm; only learnings still to review get the box (it offers "Review them first").
  const [closing, setClosing] = useState(false);
  const askClose = () => {
    if (pending.length) return setConfirm("close");
    setClosing(true);
    api.huddleAction(slug, h.id, "close").catch((e) => onError((e as Error).message)).finally(() => setClosing(false));
  };
  const countdown = closed ? null : closeCountdown(h, now);
  const spenders = members(h).filter((p) => (p.costUsd ?? 0) > 0).sort((a, b) => (b.costUsd ?? 0) - (a.costUsd ?? 0));

  // ↓ next for you: the next highlighted message below the top of the feed, else the first one.
  const jump = () => {
    if (view !== "chat") {
      pickView("chat");
      requestAnimationFrame(jump);
      return;
    }
    const el = log.current;
    if (!el) return;
    const top = el.getBoundingClientRect().top + 8;
    const all = [...el.querySelectorAll<HTMLElement>(".for-you")];
    const next = all.find((m) => m.getBoundingClientRect().top > top) ?? all[0];
    next?.scrollIntoView({ block: "center", behavior: reducedMotion() ? "auto" : "smooth" });
  };

  // Earlier rounds and New huddle share a picker.
  const rounds = state.list.length > 1;
  const stateLabel = brake ? (
    <span className="huddle-state brake">■ Paused</span>
  ) : quiet ? (
    <span className="huddle-state quiet">● All quiet</span>
  ) : (
    <span className={`huddle-state ${h.status}`}>{STATE_LABEL[h.status]}</span>
  );
  // Desktop: round · status · plan % used of its budget on one line; when it started, the message count and what the
  // number covers open on hover or a tap.
  const budgetShortText = budgetShort(plan.used, plan.budget, max);
  // A mixed huddle: "5 on Claude · 3% used of a 9% budget · 3 on Codex, your plan" (only Claude counts against the budget).
  const split = aiSplit(members(h));
  const barTip = [
    `${closed && h.closedAt ? `Closed ${clock(h.closedAt)} · read-only` : `Started ${clock(h.createdAt)}`} · ${h.seq} message${h.seq === 1 ? "" : "s"}`,
    quiet && h.idleSince ? `All quiet: nobody is working, no tag is unanswered and no finding is open, idle ${idleFor(h.idleSince, now)}.` : null,
    `${budgetSentence(plan.used, plan.budget, max)} The budget counts the work of everyone in it, and what the one at the desk answers here. It also shows on the ticket card and its Usage tab.`,
    split ? `It counts teammates on Claude only: those on ${split.others.map(([a]) => aiName(a)).join(" or ")} run on your plan and add nothing to it.` : null,
    h.claudeCapped ? "The budget is used up: the teammates on Claude stopped, the others carry on. Resume with more budget to bring them back." : null,
  ].filter(Boolean).join("\n");
  const budget = (
    <TapTip className={`hd-budget${overBudget ? " hd-over" : ""}`} tip={barTip} label={`${budgetShortText}; more about this huddle`}>
      {budgetShortText}
    </TapTip>
  );
  const head = (
    <>
      <span className="hd-head-meta">
        {stateLabel}<span aria-hidden> · </span>
        <span role="status">
          {!phone && <>{count} {count === 1 ? "teammate" : "teammates"} · </>}
          {working} working · {finished} finished
        </span>
        <span aria-hidden> · </span>
        {split ? (
          <>
            {split.claude} on Claude<span aria-hidden> · </span>{budget}
            <span className="hd-onplan">{split.others.map(([a, n]) => <span key={a}><span aria-hidden> · </span>{onPlanText(n, aiName(a))}</span>)}</span>
          </>
        ) : budget}
      </span>
    </>
  );
  // Shared overflow actions: every bar action that applies now (a brake's Resume buttons stay in its banner).
  const actions: MenuItem[] = [];
  if (!closed) {
    if (count < h.maxParticipants) {
      actions.push({ label: "+ Add teammate", onSelect: () => { setAdding(true); setPane("chat"); } });
      if (invitable.length) actions.push({ label: "+ Invite ticket", onSelect: () => setSheet("invite") });
    }
  }
  if (learnings.length) {
    actions.push({ label: "Learnings", icon: <CapIcon />, onSelect: () => setLearningsOpen(true),
      badge: pending.length ? <span className="for-you-pill">{pending.length}</span> : <span className="hd-learn-done">✓ all reviewed</span> });
  }
  if (squadable) actions.push({ label: "Save as squad…", title: SAVE_SQUAD_TIP, onSelect: () => setSavingSquad(true) });
  if (rounds) actions.push({ label: roundLabel(state.list, h), onSelect: () => setSheet("rounds"), badge: <span className="muted small">Rounds ›</span> });
  else if (closed) actions.push({ label: "New huddle", onSelect: onNew });
  if (h.summary) actions.push({ label: "Read the summary", onSelect: () => onOpenOutput(h.summary!) });
  if (!closed) {
    if (h.status === "stopped") {
      if (!brake) {
        if (!overBudget) actions.push({ label: "▶ Resume", onSelect: () => resume() });
        for (const n of BUDGET_STEPS) {
          const add = budgetRaise(spent, max, n);
          actions.push({ label: `▶ Resume: ${stepLabel(n, plan.rate).replace(/^A/, "a")}`, title: `Raise the budget to ${raisedTo(max, add, plan.rate)}`, onSelect: () => resume(add) });
        }
      }
    } else actions.push({ label: "■ Stop everyone", danger: true, title: STOP_AGENTS_TIP, onSelect: () => setConfirm("stop") });
    actions.push({ label: "Close huddle", onSelect: askClose });
  }
  const current = state.list[0];
  const roundItems: MenuItem[] = [
    ...state.list.map((x) => ({
      label: roundLabel(state.list, x), onSelect: () => onSelect(x.id === current?.id ? null : x.id),
      badge: <span className={`hd-round-pill ${x.status}`}>{STATE_LABEL[x.status]}</span>,
    })),
    ...(current?.status === "closed" ? [{ label: "+ New huddle", onSelect: onNew }] : []),
  ];

  // The view tabs (desktop: their own line, so the face row gets the full width; phone: one button at the start of the
  // face row, so Chat / People / Finds stays the only tab row) and, except on Table, the slim face row. On a desktop it
  // spans the feed and the sidebar, so at 1280px wide five or more faces show.
  const viewbar = (
    <div className={`hd-viewbar${view === "table" ? " tabs-only" : ""}`}>
      {phone ? <ViewPick view={view} onPick={pickView} /> : <ViewTabs view={view} onPick={pickView} forYou={forYou} onNextForYou={jump} />}
      {view !== "table" && <FaceStrip h={h} seats={seats} open={seatOpen} onOpen={setSeatOpen} speaking={speaking} />}
    </div>
  );

  return (
    <div className="huddle">
      {phone ? (
        // Status and actions above the phone panes.
        <>
          <div className="huddle-bar hd-head">
            {head}
            <span className="spacer" />
            <button className="btn ghost hd-more" onClick={() => setSheet("actions")} aria-label="Huddle actions" aria-haspopup="menu">
              <MoreIcon size={20} />{pending.length > 0 && <span className="pn-dot" />}
            </button>
          </div>
          <div className="hd-seg" role="tablist" aria-label="Huddle view">
            {([["chat", "Chat", forYou], ["people", "People", count], ["findings", "Finds", openFindings]] as const).map(([k, label, n]) => (
              // Chat again while it shows: jump to the next message that tags you.
              <button key={k} role="tab" aria-selected={pane === k} className={pane === k ? "on" : undefined}
                onClick={() => (k === "chat" && pane === "chat" && forYou > 0 ? jump() : setPane(k))}
                title={k === "chat" && forYou > 0 ? `${forYou} for you: tap again to jump` : undefined}>
                {label}{n > 0 && (k === "chat" ? <span className="for-you-pill">{n}</span> : <span className="hd-seg-n">{n}</span>)}
              </button>
            ))}
          </div>
        </>
      ) : (
        <div className="huddle-bar hd-desktop">
          {head}
          <span className="spacer" />
          {squadable && <button className="btn small ghost hd-save" onClick={() => setSavingSquad(true)} title={SAVE_SQUAD_TIP}>Save as squad…</button>}
          {!closed && count < h.maxParticipants && <button className="btn small hd-add" onClick={() => setAdding(!adding)}>+ Add teammate</button>}
          <HeaderMenu label="Huddle actions" theme={false} alert={pending.length > 0} items={actions} />
        </div>
      )}
      {!phone && sheet && (
        <Modal title={sheet === "invite" ? "Invite a ticket" : "Huddles of this ticket"} onClose={() => setSheet(null)}>
          {sheet === "invite" ? (
            <Select ariaLabel="Invite a ticket" value={"" as string} renderValue={() => "+ Invite ticket"}
              options={invitable.map((t) => ({ value: t.id, label: t.title, hint: t.id }))}
              onChange={(id) => { setSheet(null); run(api.inviteToHuddle(slug, h.id, id)); }} />
          ) : (
            <div className="hd-round-options">
              {(sheet === "rounds" ? roundItems : actions).map((item, i) => {
                const summary = sheet === "rounds" && state.list[i]?.summary;
                return (
                  <div className="hd-round" key={i}>
                    <button className="btn" onClick={() => { setSheet(null); item.onSelect(); }}>{item.label} {item.badge}</button>
                    {summary && <button className="link-btn" onClick={() => { setSheet(null); onOpenOutput(summary); }}>Summary</button>}
                  </div>
                );
              })}
            </div>
          )}
        </Modal>
      )}
      {phone && sheet === "actions" && <MoreSheet label="Huddle actions" items={actions} onClose={() => setSheet(null)}
        footer={`${closed && h.closedAt ? `Closed ${clock(h.closedAt)} · read-only` : `Started ${clock(h.createdAt)}`} · ${h.seq} message${h.seq === 1 ? "" : "s"}`} />}
      {phone && sheet === "invite" && <MoreSheet label="Invite a ticket" onClose={() => setSheet(null)}
        items={invitable.map((t) => ({ label: t.title, badge: <span className="muted small">{t.id}</span>, onSelect: () => run(api.inviteToHuddle(slug, h.id, t.id)) }))} />}
      {phone && sheet === "rounds" && <MoreSheet label="Huddles of this ticket" items={roundItems} onClose={() => setSheet(null)}
        footer={current && current.status !== "closed" ? "Only one huddle runs at a time: close the current one to start a new round." : null} />}
      {quiet && !h.closeRequest && (
        // One line and the next step; the tooltip says why it shows.
        <div className={`hd-banner quiet${idle ? " idle" : ""}`}
          title={idle ? `Everyone has been idle for ${idleFor(h.idleSince!, now)}, so it no longer counts as live. Check the result, then close it, or keep it open.`
            : "Nobody working, no open tags, no open findings. Check the result, then close."}>
          <span className="hd-banner-text">{idle ? <><b>Finished?</b> Idle for {idleFor(h.idleSince!, now)}</> : <><b>All quiet</b> · nothing open</>}</span>
          <button className="btn small primary" onClick={askClose}>Close</button>
          {idle && <button className="btn small" onClick={() => keepHuddleOpen(h)} title="Count it as live again until it goes quiet next time">Keep open</button>}
        </div>
      )}
      {/* The brake dock already shows the close request when the budget stopped a finished huddle. */}
      {h.closeRequest && !closed && !doneStop && (
        // One line (tap to read it all) and Close; on a phone the summary is in the ⋯ sheet.
        // A user huddle closes by itself after the grace: the line counts down, Keep open stops it.
        <div className={`huddle-close-ask compact${askOpen ? " open" : ""}`}>
          <button className="hd-ask-text" aria-expanded={askOpen} onClick={() => setAskOpen((o) => !o)}>
            {countdown ? <><b>{countdown}</b> · @{h.closeRequest.by}: {clause(h.closeRequest.reason)}</>
              : <><b>@{h.closeRequest.by}</b> asks to close: {clause(h.closeRequest.reason)}</>}
          </button>
          {!phone && h.summary && <button className="btn small" onClick={() => onOpenOutput(h.summary!)}>Summary</button>}
          {countdown && <button className="btn small" onClick={() => run(api.huddleAction(slug, h.id, "keep-open"))}
            title="Don't close it by itself; it stays open until you close it">Keep open</button>}
          <button className="btn small primary" onClick={askClose} disabled={closing}>{closing ? "Closing…" : "Close"}</button>
        </div>
      )}
      {adding && !closed && <AddAgent key={seed?.n} slug={slug} huddle={h} preset={addSeed ?? undefined} onDone={() => setAdding(false)} onError={onError} />}
      {!phone && viewbar}
      <div className={`huddle-body${side.dragging ? " resizing" : ""}`} ref={body} style={{ "--hd-side-w": `${side.width}px` } as React.CSSProperties}>
        {(!phone || pane === "chat") && <div className="huddle-feed" ref={feedRef}>
          {phone && viewbar}
          {view === "table" && (
            <div className={`hd-table-view${phone || feedW < TABLE_MIN_W ? " narrow" : ""}`}>
              <HuddleTable h={h} seats={seats} messages={state.messages} open={seatOpen} onOpen={setSeatOpen}
                onAll={() => (phone ? setPane("people") : setEveryone(true))} onPost={openInChat} />
            </div>
          )}
          {view === "threads" && <ThreadsView messages={state.messages} hasMore={state.hasMore} onJump={openInChat} />}
          {view === "timeline" && <TimelineView h={h} seats={seats} messages={state.messages} hasMore={state.hasMore} onJump={openInChat} />}
          {view === "chat" && only && <FilterBar handle={only} onClear={() => setOnly(null)} />}
          <Feed slug={slug} huddle={h} state={state} handles={handles} scroller={log} onSeen={(seq) => run(api.huddleSeen(slug, h.id, seq))} onError={onError}
            hidden={view !== "chat"} only={only} />
          {brake && !closed ? (
            // A brake stopped it: the dock takes the message box's place (its unfolded part can still open the box).
            <BrakeDock slug={slug} ticket={ticket} huddle={h} reason={brake} spent={spent} max={max} plan={plan} done={doneStop} spenders={spenders} prefill={prefill}
              onResume={resume} onClose={askClose} onOpenOutput={onOpenOutput}>
              <Composer onPosted={onPosted} slug={slug} ticket={ticket} huddle={h} onError={onError} prefill={prefill} onPrefilled={() => setPrefill(null)} onOpenOutput={onOpenOutput} />
            </BrakeDock>
          ) : (
            <Composer onPosted={onPosted} slug={slug} ticket={ticket} huddle={h} onError={onError} prefill={prefill} onPrefilled={() => setPrefill(null)} onOpenOutput={onOpenOutput}
              stopped={h.status === "stopped" ? { spent, max, rate: plan.rate, overBudget, onResume: resume } : undefined} />
          )}
        </div>}
        {viewed && (
          <SessionPanel slug={slug} huddle={h} participant={viewed} onClose={() => setViewing(null)} onStep={stepViewing}
            onMessage={(handle) => {
              setPrefill((x) => ({ handle, n: (x?.n ?? 0) + 1 }));
              if (phone) { setViewing(null); setPane("chat"); }
              pickView("chat");
            }} onOpenChat={onOpenChat} onOpenTicket={onOpenTicket} />
        )}
        {!phone && !viewed && (
          <div className="hd-side-resize" role="separator" aria-orientation="vertical" aria-label="Resize sidebar"
            aria-valuenow={side.width} tabIndex={0} title="Drag to resize · double-click to reset" {...side.handle} />
        )}
        {(!phone || pane !== "chat") && (
          <aside className="huddle-side">
            {(!phone || pane === "people") && (
              <>
                <NeedsLook h={h} seats={seats} open={seatOpen} onOpen={setSeatOpen} />
                <Brief slug={slug} huddle={h} handles={handles} onError={onError} />
                {/* The table shows everyone; on a desktop the full list (mode, stop, restart) folds under Everyone. */}
                {phone || everyone ? (
                  <Roster slug={slug} huddle={h} onError={onError} viewing={viewing} onView={(handle) => setViewing((v) => (v === handle ? null : handle))}
                    onFold={phone ? undefined : () => setEveryone(false)} />
                ) : (
                  <button className="hd-everyone" onClick={() => setEveryone(true)} aria-expanded={false}>
                    <ChevronRightIcon size={12} /> Everyone <span className="hd-cap">{count}/{h.maxParticipants}</span>
                    <span className="muted small">mode, stop, restart</span>
                  </button>
                )}
              </>
            )}
            {(!phone || pane === "findings") && <Findings slug={slug} huddle={h} handles={handles} onError={onError} />}
          </aside>
        )}
        {showLearnings && <Learnings slug={slug} huddle={h} onClose={() => setLearningsOpen(false)} onError={onError} onOpenTeam={onOpenTeam} />}
      </div>
      {seatP && (
        <SeatSheet h={h} p={seatP} onClose={() => setSeatOpen(null)}
          onMessage={(handle) => { setPrefill((x) => ({ handle, n: (x?.n ?? 0) + 1 })); pickView("chat"); if (phone) setPane("chat"); }}
          onOpenTeammate={onOpenTeam ? (name) => onOpenTeam({ action: "open", name }) : undefined}
          onWork={(handle) => setViewing(handle)} onOpenChat={onOpenChat}
          filtered={only === seatP.handle} onFilter={(handle) => { setOnly(handle); if (handle) { pickView("chat"); if (phone) setPane("chat"); } }} />
      )}
      {savingSquad && <SaveAsSquad slug={slug} huddle={h} onClose={() => setSavingSquad(false)} onOpenTeam={onOpenTeam} />}
      {confirm === "stop" && (
        <ConfirmDialog title="Stop everyone?" confirmLabel="Stop everyone" busyLabel="Stopping…" onCancel={() => setConfirm(null)}
          onConfirm={async () => { await api.huddleAction(slug, h.id, "stop"); setConfirm(null); }}>
          <p>{STOP_AGENTS_TIP} Everyone in the huddle stops now; nobody is woken until you resume it.</p>
        </ConfirmDialog>
      )}
      {confirm === "close" && (
        <ConfirmDialog title="Close the huddle?" confirmLabel="Close huddle" busyLabel="Closing…" onCancel={() => setConfirm(null)}
          onConfirm={async () => { await api.huddleAction(slug, h.id, "close"); setConfirm(null); }}>
          <p>The huddle's runs stop and it becomes read-only; its history stays here. The ticket's own run keeps going. Their copies of the folder are removed when all their changes were handed in.</p>
          {pending.length > 0 && (
            <div className="hd-close-learnings">
              <p>
                <b>{pending.length} learning{pending.length === 1 ? "" : "s"} still to review.</b> They stay here after closing, but teammates with these roles
                won't get them until you save them:
              </p>
              <ul>{pending.map((l) => <li key={l.id}><span className="muted">@{l.from}:</span> {l.text}</li>)}</ul>
              <button className="btn small primary" onClick={() => {
                setConfirm(null);
                setLearningsOpen(true);
              }}>Review them first</button>
            </div>
          )}
        </ConfirmDialog>
      )}
    </div>
  );
}

/**
 * Learnings to review, in a drawer over the feed: teammates agents proposed. Nothing is saved until the user picks
 * where and presses Save. (Lessons agents note when they turn done go to the board's pile, see Team, Learned.)
 */
function Learnings({ slug, huddle: h, onClose, onError, onOpenTeam }: {
  slug: string; huddle: Huddle; onClose: () => void; onError: (m: string) => void; onOpenTeam?: (r: TeamRequest) => void;
}) {
  // Reloaded when a proposed teammate or squad is saved, so the other cards see it.
  const saved = (h.learnings ?? []).filter((l) => (l.teammate || l.squad) && l.status === "saved").length;
  const presets = usePresets(slug, saved);
  useLayer(onClose, { skipInInputs: true });
  const shown = (h.learnings ?? []).filter((l) => l.status !== "discarded" && (!!l.teammate || !!l.squad));
  const pending = shown.filter((l) => l.status === "pending");
  return (
    <section className="hd-learnings" aria-label="Learnings to review">
      <div className="hd-learnings-head">
        <CapIcon /> {pending.length ? "Learnings to review" : "Learnings: all reviewed"}
        {pending.length > 0 && <span className="for-you-pill">{pending.length}</span>}
        <span className="spacer" />
        <button className="icon-btn" onClick={onClose} aria-label="Close learnings" title="Close (Esc)"><CloseIcon size={12} /><KeyHint keys="Esc" /></button>
      </div>
      <div className="hd-learnings-sub muted small">
        {!pending.length ? "Every teammate and squad proposed in this huddle is saved or discarded." : "Proposed by teammates · nothing is saved until you choose."}
      </div>
      <div className="hd-learnings-list">
        {shown.map((l) => l.squad ? (
          <SquadLearning key={l.id} slug={slug} huddle={h} l={l} squad={l.squad} presets={presets} onError={onError} onOpenTeam={onOpenTeam} />
        ) : l.teammate && (
          <TeammateLearning key={l.id} slug={slug} huddle={h} l={l} teammate={l.teammate} presets={presets} onError={onError} onOpenTeam={onOpenTeam} />
        ))}
      </div>
    </section>
  );
}

/** A squad an agent proposed (propose_squad): the squad card, saved for this board or all boards with its new teammates. */
function SquadLearning({ slug, huddle: h, l, squad, presets, onError, onOpenTeam }: {
  slug: string; huddle: Huddle; l: HuddleLearning; squad: SquadProposal; presets: HuddlePreset[] | null; onError: (m: string) => void;
  onOpenTeam?: (r: TeamRequest) => void;
}) {
  const card = { huddleId: h.id, learningId: l.id };
  const { busy, save, confirm } = useSquadSave(slug, card, () => {}, onError);
  const [discarding, setDiscarding] = useState(false);
  return (
    <div className={`hd-learning ${l.status}`}>
      <div className="hd-learning-who"><b>@{l.from}</b>{participantRole({ handle: l.from, role: l.role, kind: "agent" }) ? ` · ${l.role}` : ""}</div>
      <div className="hd-learning-main">
        {l.status === "saved" ? (
          <SquadSavedView label={squad.squad.label || l.target} scope={l.scope === "general" ? "global" : "board"}
            onOpenTeam={onOpenTeam && (() => onOpenTeam({ action: "squads" }))} />
        ) : (
          <SquadCardView proposal={squad} presets={presets} kicker={`Squad proposed by @${l.from}`} busy={busy || discarding} dismissLabel="Discard"
            onSave={(scope) => save(squad.squad, scope)}
            onEdit={onOpenTeam && (() => onOpenTeam({ action: "squad", draft: squad.squad, card }))}
            onDismiss={() => {
              setDiscarding(true);
              api.discardLearning(slug, h.id, l.id).catch((e) => onError((e as Error).message)).finally(() => setDiscarding(false));
            }} />
        )}
        {confirm}
      </div>
    </div>
  );
}

const SAVE_SQUAD_TIP = "The board writes this huddle up as a squad (its people, their focus, how it was run, the budget) that you can start on any ticket. Nothing is saved until you choose.";

/** The huddle's setup as it is, for the editor when Claude couldn't write the squad and the daemon sent none. */
function setupOf(h: Huddle): SquadDraft {
  const roster = members(h).filter((p) => p.kind === "agent").map((p) => ({
    ...(p.preset ? { preset: p.preset } : { role: p.role }), handle: p.handle, focus: p.focus || undefined, mode: p.mode,
    ...(h.host === p.handle ? { host: true } : {}),
  }));
  return { name: "", label: "", description: "", roster, rounds: null, maxCostUsd: h.maxCostUsd ?? null, report: "", hostRules: h.hostRules ?? "" };
}

type SquadStep =
  | { kind: "writing" }
  | { kind: "failed"; error: string; setup: SquadDraft }
  | { kind: "card"; proposal: SquadProposal }
  | { kind: "saved"; label: string; scope: Level; teammates: { created: string[]; reused: string[] } };

/**
 * "Save as squad…": one call has Claude write the huddle up as a generic squad ("Writing the squad…"), then the squad
 * card. On failure: the error, Retry, and Open the editor (filled in with the huddle's setup as it was).
 */
function SaveAsSquad({ slug, huddle: h, onClose, onOpenTeam }: { slug: string; huddle: Huddle; onClose: () => void; onOpenTeam?: (r: TeamRequest) => void }) {
  const [step, setStep] = useState<SquadStep>({ kind: "writing" });
  const [err, setErr] = useState<string | null>(null);
  const [savedN, setSavedN] = useState(0);
  const presets = usePresets(slug, savedN);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);
  const write = () => {
    setErr(null);
    setStep({ kind: "writing" });
    api.genericSquad(slug, h.id).then(
      (r) => live.current && setStep(r.proposal ? { kind: "card", proposal: r.proposal } : { kind: "failed", error: r.error ?? "No squad came out of it.", setup: r.setup }),
      (e) => live.current && setStep({ kind: "failed", error: (e as Error).message, setup: setupOf(h) }),
    );
  };
  useEffect(write, [h.id]);
  const { busy, save, confirm } = useSquadSave(slug, undefined, (out, scope) => {
    setSavedN((n) => n + 1);
    setStep({ kind: "saved", label: out.squad.label, scope, teammates: out.teammates });
  }, setErr);
  const openEditor = (draft: SquadDraft) => {
    onClose();
    onOpenTeam?.({ action: "squad", draft });
  };
  return (
    <Modal title="Save as squad" onClose={onClose}>
      <div className="form save-squad">
        {step.kind === "writing" && (
          <div className="save-squad-writing">
            <div><span className="spinner" /> <b>Writing the squad…</b></div>
            <p className="muted small">The board turns this huddle into a squad you can start on any ticket: its people and their focus, how it was run, and the budget, without this ticket's details. It takes up to a few minutes. Nothing is saved until you choose.</p>
          </div>
        )}
        {step.kind === "failed" && (
          <>
            <div className="banner error inline" role="alert">{step.error}</div>
            <p className="muted small">Try again, or open the squad editor filled in with this huddle's setup as it was and make it general yourself.</p>
            <div className="form-actions">
              <span className="spacer" />
              {onOpenTeam && <button className="btn small" onClick={() => openEditor(step.setup)}>Open the editor</button>}
              <button className="btn small primary" onClick={write}>Retry</button>
            </div>
          </>
        )}
        {step.kind === "card" && (
          <>
            {err && <div className="banner error inline" role="alert">{err}</div>}
            <SquadCardView proposal={step.proposal} presets={presets} kicker="Squad from this huddle" busy={busy}
              onSave={(scope) => { setErr(null); save(step.proposal.squad, scope); }}
              onEdit={onOpenTeam && (() => openEditor(step.proposal.squad))}
              onDismiss={onClose} />
          </>
        )}
        {step.kind === "saved" && (
          <>
            <SquadSavedView label={step.label} scope={step.scope} teammates={step.teammates}
              onOpenTeam={onOpenTeam && (() => { onClose(); onOpenTeam({ action: "squads" }); })} />
            <p className="muted small">Start it on any ticket: Huddle tab, pick the squad, check the topic, Start.</p>
            <div className="form-actions"><span className="spacer" /><button className="btn small" onClick={onClose}>Done</button></div>
          </>
        )}
        {confirm}
      </div>
    </Modal>
  );
}

/** A teammate an agent proposed (propose_teammate): saved for all boards (scope general) or this board (repo), as in a chat card. */
function TeammateLearning({ slug, huddle: h, l, teammate, presets, onError, onOpenTeam }: {
  slug: string; huddle: Huddle; l: HuddleLearning; teammate: TeammateProposal; presets: HuddlePreset[] | null; onError: (m: string) => void;
  onOpenTeam?: (r: TeamRequest) => void;
}) {
  const [busy, setBusy] = useState(false);
  const gallery = useTeammateGallery(l.status === "saved" ? "" : slug);
  const act = async (p: Promise<unknown>) => {
    setBusy(true);
    try {
      await p;
    } catch (e) {
      onError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const scope = (s: Level) => (s === "global" ? "general" as const : "repo" as const);
  return (
    <div className={`hd-learning ${l.status}`}>
      <div className="hd-learning-who"><b>@{l.from}</b>{participantRole({ handle: l.from, role: l.role, kind: "agent" }) ? ` · ${l.role}` : ""}</div>
      <div className="hd-learning-main">
        {l.status === "saved" ? (
          <div className="proposal teammate-card applied">
            <span className="proposal-tag">Teammate saved</span>
            <div className="proposal-actions">
              <span className="badge ok">{savedText(l.target, l.scope === "general" ? "global" : "board")}</span>
              {onOpenTeam && <button className="btn small ghost" onClick={() => onOpenTeam({ action: "open", name: l.target })}>Open in Team</button>}
            </div>
          </div>
        ) : (
          <TeammateProposalView proposal={teammate} presets={presets} gallery={gallery} busy={busy} initialScope={l.scope === "general" ? "global" : "board"} dismissLabel="Discard"
            onScope={(s) => act(api.editLearning(slug, h.id, l.id, { scope: scope(s) }))}
            onSave={(s) => act(api.saveLearning(slug, h.id, l.id, { scope: scope(s) }))}
            onDismiss={() => act(api.discardLearning(slug, h.id, l.id))} />
        )}
      </div>
    </div>
  );
}

/** The message feed: system lines, messages with @mention chips, finding highlights. Sticks to the bottom while you're there. */
function Feed({ slug, huddle: h, state, handles, scroller, onSeen, onError, hidden = false, only = null }: {
  slug: string; huddle: Huddle; state: HuddleState; handles: string[]; scroller: RefObject<HTMLDivElement>; onSeen: (seq: number) => void; onError: (m: string) => void;
  /** Another view tab shows: the log stays mounted (its place kept) but hidden, and counts as not seen. */
  hidden?: boolean;
  /** The person filter: messages @only neither wrote nor was tagged in are dimmed. */
  only?: string | null;
}) {
  // Where the log was scrolled, kept while another tab hides it (a hidden box loses its scroll place).
  const pos = useRef({ top: 0, stick: true });
  const keep = useRef<number | null>(null);
  const sent = useRef(0);
  const [loading, setLoading] = useState(false);
  const byHandle = new Map(h.participants.map((p) => [p.handle, p]));
  const last = state.messages.at(-1)?.seq;
  const providers = useProviders();
  // "on Claude Opus" after a name: only for messages written while the seat ran on another AI than its saved one.
  const bylines = aiBylines(state.messages, h.participants, providers);

  // Viewing the latest message (at the bottom, in a visible window) counts as seeing what tagged you: "for you" clears.
  const seen = () => {
    if (h.status === "closed" || !(h.forYou ?? 0) || !last || last <= (h.forYouSince ?? 0) || last <= sent.current) return;
    if (hidden || !pos.current.stick || document.visibilityState !== "visible") return;
    sent.current = last;
    onSeen(last);
  };
  useEffect(seen);
  useEffect(() => {
    document.addEventListener("visibilitychange", seen);
    return () => document.removeEventListener("visibilitychange", seen);
  });

  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el || hidden) return;
    if (keep.current !== null) {
      el.scrollTop = el.scrollHeight - keep.current;
      keep.current = null;
    } else if (pos.current.stick) el.scrollTop = el.scrollHeight;
  }, [last, state.messages.length]);
  // Back on the Chat tab: the latest message if you were at the bottom, else where you were.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el || hidden) return;
    el.scrollTop = pos.current.stick ? el.scrollHeight : pos.current.top;
  }, [hidden]);

  const earlier = async () => {
    const el = scroller.current;
    setLoading(true);
    keep.current = el ? el.scrollHeight - el.scrollTop : null;
    try {
      await state.loadEarlier();
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="huddle-log" ref={scroller} aria-live="polite" hidden={hidden}
      onScroll={(e) => {
        const position = readPosition(e.currentTarget);
        if (!position) return;
        pos.current = position;
        seen();
      }}>
      {state.hasMore && <button className="btn ghost small load-earlier" onClick={earlier} disabled={loading}>{loading ? "Loading…" : "Load earlier"}</button>}
      {state.messages.map((m) => (
        m.kind === "handin" ? (
          <HandInCard key={m.seq} slug={slug} huddle={h} m={m} p={byHandle.get(m.from)} handles={handles} onError={onError} dim={!!only && !showsPerson(m, only)} />
        ) : (
          <Message key={m.seq} m={m} p={byHandle.get(m.from)} handles={handles} forYou={h.status !== "closed" && isForYou(m, h.forYouSince ?? 0)}
            byline={bylines.get(m.seq)} byHandle={byHandle} closed={h.status === "closed"} dim={!!only && !showsPerson(m, only)} />
        )
      ))}
    </div>
  );
}

/** forYou: it tags the user since their last post, action or view of the latest message (outlined, and a stop for "next for you"). */
function Message({ m, p, handles, forYou, byline, byHandle, closed, dim = false }: {
  m: HuddleMessage; p: HuddleParticipant | undefined; handles: string[]; forYou: boolean; byline?: string; byHandle: Map<string, HuddleParticipant>; closed: boolean;
  /** The person filter hides it from view: dimmed, still in place. */
  dim?: boolean;
}) {
  const dimmed = dim ? " hd-dim" : "";
  // A note about a seat's AI (limit, pause, back on, added from the gallery): a tinted pill with the faces it is about.
  const note = m.kind === "system" ? aiNote(m.text, handles) : null;
  if (note) {
    const faces = note.who.map((x) => byHandle.get(x)).filter((x): x is HuddleParticipant => !!x).slice(0, 4);
    return (
      <div className={`hd-note ${note.tone}${forYou ? " for-you" : ""}${dimmed}`} title={fullTime(m.ts)} data-seq={m.seq}>
        {faces.length > 0 && <span className="hd-note-faces" aria-hidden>{faces.map((x) => <SeatFace key={x.handle} p={x} size={22} closed={closed} />)}</span>}
        <span><MentionText text={m.text} handles={handles} /></span>
      </div>
    );
  }
  if (m.kind === "system") {
    // One line of small grey text; roster churn (joined, mode switched) hides on a phone unless it tags you.
    return <div className={`hd-sys${forYou ? " for-you" : rosterNoise(m.text) ? " roster" : ""}${dimmed}`} title={fullTime(m.ts)} data-seq={m.seq}><MentionText text={m.text} handles={handles} /></div>;
  }
  const mine = m.from === "you";
  return (
    <div className={`hd-msg${mine ? " mine" : ""}${forYou ? " for-you" : ""}${dimmed}`} data-seq={m.seq}>
      {!mine && <HelperFace p={p ?? { handle: m.from }} size={34} className="hd-face" />}
      <div className="hd-msg-body">
        <div className="hd-msg-head">
          <b>{mine ? "You" : `@${m.from}`}</b>
          {byline && <span className="hd-byline-ai">· {byline}</span>}
          {/* Role, mode and "for you" are for the wide screen; a phone shows the name and time only. */}
          {!mine && p && p.kind !== "human" && participantRole(p) && <span className="muted hd-wide">{participantRole(p)}</span>}
          <time className="muted" dateTime={m.ts} title={[fullTime(m.ts), sourceLabel(m.source)].filter(Boolean).join(" · ")}>· {clock(m.ts)}</time>
          {p?.mode === "monitor" && p.kind !== "human" && <span className="hd-mode monitor hd-wide">{MODE_LABEL.monitor}</span>}
          {forYou && <span className="hd-for-you hd-wide">· for you</span>}
        </div>
        <div className="hd-bubble">
          {m.kind === "finding" && <span className="hd-finding-tag"><WarnIcon size={12} /> Finding</span>}
          <Markdown text={m.text} handles={handles} />
        </div>
      </div>
    </div>
  );
}

/** Changes a helper handed in, on one line ("@qa changed 3 files", Accept / Reject); the summary and file list open with a tap. */
function HandInCard({ slug, huddle: h, m, p, handles, onError, dim = false }: {
  slug: string; huddle: Huddle; m: HuddleMessage; p: HuddleParticipant | undefined; handles: string[]; onError: (m: string) => void; dim?: boolean;
}) {
  const x: HandIn | undefined = h.handIns?.find((y) => y.id === m.handIn);
  const [busy, setBusy] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState("");
  const [more, setMore] = useState(false);
  const decide = async (accept: boolean) => {
    setBusy(true);
    try {
      await api.reviewHandIn(slug, h.id, m.handIn!, accept, reason.trim());
      setRejecting(false);
    } catch (e) {
      onError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const open = x?.status === "waiting" && h.status !== "closed";
  const line = x ? handInLine(x) : null;
  return (
    <div className={`hd-handin ${x?.status ?? "waiting"}${dim ? " hd-dim" : ""}`} data-seq={m.seq}>
      <HelperFace p={p ?? { handle: m.from }} size={24} />
      <button className="hd-handin-line" aria-expanded={more} onClick={() => setMore((o) => !o)} title={x ? handInStatus(x) : undefined}>
        <b>@{m.from}</b> {line?.what ?? "handed in changes"}
        {line?.state && <span className={`hd-handin-state ${x!.status}`}> · {line.state}</span>}
        <time className="muted" dateTime={m.ts} title={fullTime(m.ts)}> · {clock(m.ts)}</time>
      </button>
      {open && !rejecting && (
        <span className="hd-handin-actions">
          <button className="btn small primary" disabled={busy} onClick={() => decide(true)}>Accept</button>
          <button className="btn small" disabled={busy} onClick={() => setRejecting(true)}>Reject</button>
        </span>
      )}
      {open && rejecting && (
        <div className="hd-handin-actions hd-handin-reject">
          <input className="hd-handin-reason" autoFocus value={reason} placeholder="Why? They are told." aria-label="Why you reject it"
            onChange={(e) => setReason(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && reason.trim()) decide(false); if (e.key === "Escape") setRejecting(false); }} />
          <button className="btn small" disabled={busy || !reason.trim()} onClick={() => decide(false)}>Reject</button>
          <button className="btn small ghost" disabled={busy} onClick={() => setRejecting(false)}>Cancel</button>
        </div>
      )}
      {more && (
        <div className="hd-handin-more">
          <Markdown text={x?.summary ?? m.text} handles={handles} />
          {x && (
            <ul className="hd-handin-files">
              {handInGroups(x.files).map(([label, files]) => (
                <li key={label}><span className="muted">{label}:</span> {files.join(", ")}</li>
              ))}
            </ul>
          )}
          {x && <div className={`hd-handin-status ${x.status}`}>{handInStatus(x)}</div>}
        </div>
      )}
    </div>
  );
}

/** Plain text with @mention chips (system lines). */
function MentionText({ text, handles }: { text: string; handles: string[] }) {
  const known = new Set(handles);
  const parts = text.split(/(@[a-z0-9][a-z0-9_-]*)/gi);
  return <>{parts.map((s, i) => {
    const h = s.slice(1).toLowerCase();
    return i % 2 && known.has(h) ? <span key={i} className={`at-chip${h === "you" ? " me" : ""}`}>{s}</span> : <Fragment key={i}>{s}</Fragment>;
  })}</>;
}

/** The user's message box, with @ autocomplete (@main, @all, handles). */
/**
 * A brake (budget, message limit, loop) stopped the huddle: a card where the message box was. Folded (the default,
 * remembered per huddle) it is one line and the next step; unfolded it adds the close request, the spend and every
 * way to resume, and can open the message box (`children`).
 */
function BrakeDock({ slug, ticket, huddle: h, reason, spent, max, plan, done, spenders, prefill, onResume, onClose, onOpenOutput, children }: {
  slug: string; ticket: Ticket; huddle: Huddle; reason: NonNullable<Huddle["stopReason"]>; spent: number; max: number; done: boolean;
  /** huddlePlan(): plan % used, the budget as plan % and the rate. */
  plan: { rate: number | null; used: number | null; budget: number | null };
  /** Message @handle from a session: opens the message box. */
  prefill: { n: number } | null;
  spenders: HuddleParticipant[]; onResume: (add?: number) => void; onClose: () => void; onOpenOutput: (name: string) => void; children: React.ReactNode;
}) {
  const [open, setOpen] = usePersistentState(formKey(slug, ticket.id, `huddle-dock-${h.id}`), () => false, (v) => !v, (v) => typeof v === "boolean");
  const [writing, setWriting] = useState(false);
  useEffect(() => {
    if (!prefill) return;
    setOpen(true);
    setWriting(true);
  }, [prefill?.n]);
  const spentOut = spent >= max;
  const summary = h.summary ? <button className="btn small" onClick={() => onOpenOutput(h.summary!)} title={`Open ${h.summary} in Outputs`}>Summary</button> : null;
  return (
    <>
      <div className={`hd-dock${open ? " open" : ""}`} role="status">
        {/* Folded: the head line and one button (the next step); the rest unfolds under ⌄. */}
        <div className="hd-dock-top">
          <button className="hd-dock-head" aria-expanded={open} onClick={() => setOpen(!open)}>
            <StopIcon />
            <span className="hd-dock-line"><b>{brakeHeadline(reason, max, done, plan.rate)}</b></span>
            <span className="hd-dock-chev" aria-hidden>⌄</span>
          </button>
          {done ? <button className="btn small primary" onClick={onClose}>Close</button>
            : spentOut ? <button className="btn small primary" onClick={() => onResume(budgetRaise(spent, max, BUDGET_STEP))}
              title={`Resume and raise the budget to ${raisedTo(max, budgetRaise(spent, max, BUDGET_STEP), plan.rate)}`}>{stepLabel(BUDGET_STEP, plan.rate)}</button>
            : <button className="btn small primary" onClick={() => onResume()}>Resume</button>}
        </div>
        {open && (
          <div className="hd-dock-body">
            {h.closeRequest ? <p><b className="hd-dock-who">@{h.closeRequest.by}</b> asks to close it: {clause(h.closeRequest.reason)}.</p>
              : done ? <p>Nobody was working and nothing was open.</p>
              : <p>Nobody wakes until you act.</p>}
            <span className={`hd-meter wide${spentOut ? " over" : ""}`} aria-hidden><i style={{ width: `${Math.min(100, (spent / max) * 100)}%` }} /></span>
            <p className="hd-dock-spend">
              {budgetSentence(plan.used, plan.budget, max)}
              {spenders.slice(0, 4).map((p) => <span key={p.handle}> · @{p.handle} {planPct(memberPlan(p, plan.rate))}</span>)}
              {spenders.length > 4 && " · …"}
            </p>
          </div>
        )}
        {open && (
          <div className="hd-dock-more">
            <span className="muted">Resume with:</span>
            {!spentOut && !done && <button className="btn small" onClick={() => onResume()}>no extra</button>}
            <BudgetSteps spent={spent} max={max} rate={plan.rate} onResume={onResume} />
          </div>
        )}
        {open && (
          <div className="hd-dock-more">
            {summary}
            {!done && <button className="btn small" onClick={onClose}>Close huddle</button>}
            {!writing && <button className="link-btn hd-dock-write" onClick={() => setWriting(true)}>Write a message</button>}
          </div>
        )}
      </div>
      {open && writing && children}
    </>
  );
}

function Composer({ onPosted, slug, ticket, huddle: h, onError, prefill, onPrefilled, onOpenOutput, stopped }: {
  slug: string; ticket: Ticket; huddle: Huddle; onError: (m: string) => void; prefill: { handle: string; n: number } | null;
  onPosted?: (seq: number) => void;
  /** The prefill is applied: cleared, so a remount (the phone's Chat pane) doesn't apply it again. */
  onPrefilled: () => void;
  onOpenOutput: (name: string) => void;
  /** Stopped with Stop agents: the box offers Resume first (a message posted now wakes nobody). */
  stopped?: { spent: number; max: number; rate: number | null; overBudget: boolean; onResume: (add?: number) => void };
}) {
  const [draft, setDraft] = usePersistentState(draftKey(slug, `${ticket.id}.huddle`), () => "", (v) => !v.trim(), (v) => typeof v === "string");
  const [sending, setSending] = useState(false);
  const [caret, setCaret] = useState(0);
  const [active, setActive] = useState(0);
  const [closedPopup, setClosedPopup] = useState(false);
  const [writing, setWriting] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  const phone = usePhone();
  const closed = h.status === "closed";
  const q = mentionQuery(draft, caret);
  const options = q ? mentionCandidates(h).filter((c) => c.handle.startsWith(q.query)) : [];
  const open = !!q && options.length > 0 && !closedPopup;
  const tooLong = draft.trim().length > POST_MAX;
  const hint = tooLong ? `${draft.trim().length} / ${POST_MAX} characters: too long to post. Shorten it or split it.` : h.status === "live" ? untaggedHint(draft, h) : null;
  useEffect(() => setActive(0), [q?.query, q?.start]);
  useLayoutEffect(() => {
    if (ref.current?.clientWidth) autoGrow(ref.current);
  }, [draft, phone, writing]);
  // The column narrows or widens after the first paint (side panels open, the window resizes): fit the box again, so an
  // empty box measured while narrow doesn't stay several lines tall.
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let w = el.clientWidth;
    // Table keeps Chat mounted. Measuring a hidden textarea would collapse it to its borders.
    const ro = new ResizeObserver(() => {
      if (!el.clientWidth || el.clientWidth === w) return;
      w = el.clientWidth;
      autoGrow(el);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  // Message @handle (session viewer): the draft starts with the tag, and the box gets the focus.
  useEffect(() => {
    if (!prefill) return;
    setWriting(true);
    const tag = `@${prefill.handle} `;
    const next = draft.startsWith(tag) ? draft : tag + draft.replace(/^\s+/, "");
    setDraft(next);
    onPrefilled();
    requestAnimationFrame(() => {
      const el = ref.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(next.length, next.length);
      setCaret(next.length);
    });
  }, [prefill?.n]);

  const pick = (handle: string) => {
    if (!q) return;
    const next = `${draft.slice(0, q.start)}@${handle} ${draft.slice(caret)}`;
    const at = q.start + handle.length + 2;
    setDraft(next);
    requestAnimationFrame(() => {
      ref.current?.setSelectionRange(at, at);
      setCaret(at);
    });
  };
  const send = async () => {
    const text = draft.trim();
    if (!text || sending || closed || tooLong) return;
    setSending(true);
    try {
      const posted = await api.postHuddle(slug, h.id, text);
      setDraft("");
      onPosted?.(posted.seq);
    } catch (e) {
      onError((e as Error).message);
    } finally {
      setSending(false);
    }
  };
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (open) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        setActive((a) => (a + (e.key === "ArrowDown" ? 1 : options.length - 1)) % options.length);
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        pick(options[Math.min(active, options.length - 1)].handle);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setClosedPopup(true);
        return;
      }
    }
    if (enterSends(e)) {
      e.preventDefault();
      send();
    }
  };
  if (closed) {
    return (
      <div className="huddle-closed muted small">
        This huddle is closed: the history stays, read-only.
        {h.summary && <> <button className="link-btn" onClick={() => onOpenOutput(h.summary!)} title={`Open ${h.summary} in Outputs`}>Read its summary</button></>}
      </div>
    );
  }
  if (h.status === "stopped" && stopped && !writing && !draft.trim()) {
    return (
      <div className="hd-stopped-box">
        <span className="hd-stopped-text">Resume the huddle to send messages</span>
        {stopped.overBudget ? <BudgetSteps spent={stopped.spent} max={stopped.max} rate={stopped.rate} onResume={stopped.onResume} primary={BUDGET_STEP} />
          : <button className="btn small primary" onClick={() => stopped.onResume()}>▶ Resume</button>}
        <button className="link-btn" onClick={() => { setWriting(true); requestAnimationFrame(() => ref.current?.focus()); }}
          title="Post without resuming: nobody wakes until you resume">Write anyway</button>
      </div>
    );
  }
  return (
    <div className="composer huddle-composer">
      {open && (
        <div className="hd-pop" role="listbox" aria-label="Mention">
          {options.map((o, i) => (
            <div key={o.handle} role="option" aria-selected={i === active} className={i === active ? "on" : undefined}
              onMouseDown={(e) => { e.preventDefault(); pick(o.handle); }} onMouseEnter={() => setActive(i)}>
              <b>@{o.handle}</b> <span className="muted">· {o.label}</span>
            </div>
          ))}
        </div>
      )}
      {/* A rounded box with a round send button; the hint line shows on a wide screen, warnings everywhere. */}
      <div className="hd-comp-row">
        <textarea ref={ref} rows={1} value={draft} disabled={sending}
          placeholder={h.status === "stopped" ? "Stopped: nobody wakes until you resume…" : "Message @main, @all or @handle…"}
          onChange={(e) => { setDraft(e.target.value); setCaret(e.target.selectionStart); setClosedPopup(false); }}
          onSelect={(e) => setCaret(e.currentTarget.selectionStart)}
          onBlur={() => setClosedPopup(true)} onFocus={() => setClosedPopup(false)}
          onKeyDown={onKeyDown} aria-label="Message the huddle" />
        <button className="hd-send" disabled={!draft.trim() || sending || tooLong} onClick={send} aria-label={sending ? "Sending…" : "Send"} title="Send (Enter)">
          {sending ? <span className="spinner" /> : <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden><path d="M12 19V5M5 12l7-7 7 7" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" /></svg>}
        </button>
      </div>
      {hint ? (
        <span className="small composer-hint hd-untagged" role="status">{hint}</span>
      ) : !phone && (
        <span className="muted small composer-hint">
          You post as <b>@you</b>. Whoever you tag wakes; those who listen in read everything.
          <span className="composer-keys"> Enter to send · Shift+Enter for a new line</span>
        </span>
      )}
    </div>
  );
}

const MODE_OPTIONS = [
  { value: "tagged" as const, label: MODE_LABEL.tagged, hint: "sleeps until someone @mentions it" },
  { value: "monitor" as const, label: MODE_LABEL.monitor, hint: "reads every message: costs more" },
];

/** The pinned brief: goal and decisions, at the head of every digest the agents get. The user, leads and @main edit it. */
function Brief({ slug, huddle: h, handles, onError }: { slug: string; huddle: Huddle; handles: string[]; onError: (m: string) => void }) {
  const [edit, setEdit] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Phone: the brief shows about 4 lines (the people list stays in view) with Show more when it's longer.
  const phone = usePhone();
  const [more, setMore] = useState(false);
  const [long, setLong] = useState(false);
  const textRef = useRef<HTMLDivElement>(null);
  const closed = h.status === "closed";
  useEffect(() => setEdit(null), [h.id]);
  useLayoutEffect(() => {
    const el = textRef.current;
    setLong(!!el && phone && !more && el.scrollHeight > el.clientHeight + 2);
  }, [phone, more, h.brief?.text, edit]);
  if (closed && !h.brief) return null;
  const save = async () => {
    if (edit === null || busy) return;
    setBusy(true);
    try {
      await api.setHuddleBrief(slug, h.id, edit);
      setEdit(null);
    } catch (e) {
      onError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="hd-brief">
      <h3>
        Brief
        {!closed && edit === null && <button className="link-btn hd-brief-edit" onClick={() => setEdit(h.brief?.text ?? "")}>{h.brief ? "Edit" : "+ Add"}</button>}
      </h3>
      {edit !== null ? (
        <>
          <textarea rows={6} value={edit} maxLength={BRIEF_MAX} disabled={busy} autoFocus aria-label="Pinned brief"
            placeholder="Goal, decisions so far, constraints. Everyone reads this first." onChange={(e) => setEdit(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); setEdit(null); } }} />
          <div className="hd-brief-actions">
            <span className="muted small">{edit.length}/{BRIEF_MAX}</span>
            <span className="spacer" />
            <button className="btn small" onClick={() => setEdit(null)} disabled={busy}>Cancel</button>
            <button className="btn small primary" onClick={save} disabled={busy}>{busy ? "Saving…" : "Save"}</button>
          </div>
        </>
      ) : h.brief ? (
        <>
          <div ref={textRef} className={`hd-brief-text${phone && !more ? " clamp" : ""}${long ? " cut" : ""}`} title={`Last changed by @${h.brief.by} · ${fullTime(h.brief.at)}`}>
            <Markdown text={h.brief.text} handles={handles} />
          </div>
          {phone && (long || more) && (
            <button className="link-btn hd-brief-more" aria-expanded={more} onClick={() => setMore((m) => !m)}>{more ? "Show less" : "Show more"}</button>
          )}
        </>
      ) : (
        <button className="hd-brief-empty" onClick={() => setEdit("")}>The goal and the decisions so far. Everyone reads it first.</button>
      )}
    </section>
  );
}

/** Participants: status (restart the failed and stopped), mode, what each spent; the cap counter. */
/** Clicking a participant opens its session beside the feed (onView); `viewing` is the one open. */
function Roster({ slug, huddle: h, onError, viewing, onView, onFold }: {
  slug: string; huddle: Huddle; onError: (m: string) => void; viewing: string | null; onView: (handle: string) => void; onFold?: () => void;
}) {
  const closed = h.status === "closed";
  const rate = huddlePlan(h, 0, h.maxCostUsd ?? DEFAULT_BUDGET, usePlanRate()).rate;
  const ps = [...h.participants.filter((p) => p.kind !== "human"), ...h.participants.filter((p) => p.kind === "human")];
  const fail = (e: Error) => onError(e.message);
  const providers = useProviders();
  const accounts = useSeatAccounts();
  const setMode = (p: HuddleParticipant, mode: HuddleMode) => p.mode !== mode && api.setHuddleMode(slug, h.id, p.handle, mode).catch(fail);
  // Rows showing their details (role, status, mode, size, stop); each row is one line until its ⌄ is tapped.
  const [more, setMore] = useState<Set<string>>(() => new Set());
  const toggleMore = (handle: string) => setMore((m) => {
    const next = new Set(m);
    if (!next.delete(handle)) next.add(handle);
    return next;
  });
  return (
    <section>
      {onFold ? (
        <button className="hd-everyone open" onClick={onFold} aria-expanded>
          <ChevronDownIcon size={12} /> Everyone <span className="hd-cap">{members(h).length}/{h.maxParticipants}</span>
        </button>
      ) : <h3>Who is here <span className="hd-cap">{members(h).length}/{h.maxParticipants}</span></h3>}
      {ps.map((p) => {
        const human = p.kind === "human";
        const st = ["working", "failed", "stopped", "done", "blocked", "paused"].includes(p.status) ? p.status : "idle";
        const restartable = !closed && !human && (p.status === "failed" || p.status === "stopped");
        // An agent mid-turn: its cost climbs with every step until the turn's result settles it.
        const climbing = p.kind === "agent" && p.status === "working" && !closed;
        const activity = human ? "human" : climbing ? `${p.lastActivity || "thinking…"} (cost rises while it works)` : participantActivity(p, closed);
        const big = (p.contextTokens ?? 0) >= BIG_CONTEXT_TOKENS;
        // @main's coordinator pill already says its role.
        const role = p.handle === "main" ? null : participantRole(p);
        // Long statuses wrap to two lines in the details; the tooltip has all of it.
        const open = more.has(p.handle);
        const detail = [...new Set([participantActivity(p, closed), p.error, p.statusReason, p.lastActivity].filter((x): x is string => !!x))].join("\n");
        return (
          // One line: face (with its status dot), name, cost. The row opens the participant's steps; ⌄ shows the rest under it.
          <div key={p.handle} className={`hd-p${human ? "" : " viewable"}${viewing === p.handle ? " sel" : ""}${open ? " open" : ""}`}>
            <span className="hd-p-face" title={human ? undefined : activity} aria-hidden>
              <HelperFace p={p} size={28} mood={participantMood(p, closed)} /><span className={`hd-dot ${human ? "human" : st}`} />
            </span>
            {!human && (
              <button className="hd-p-open" onClick={() => onView(p.handle)} aria-pressed={viewing === p.handle}
                aria-label={`${viewing === p.handle ? "Close" : "Open"} @${p.handle}'s work`} title={`@${p.handle}${role ? ` · ${role}` : ""}: ${activity}`} />
            )}
            <div className="hd-p-name">
              <b>@{p.handle}</b>{!human && <span className="hd-p-role"> · {st === "idle" ? "waiting" : st}</span>}
              {restartable && (
                <button className="link-btn hd-redo" title={h.status === "live" ? `Restart @${p.handle}: it wakes now with what it hasn't read` : `Restart @${p.handle} when the huddle resumes`}
                  onClick={() => api.restartHuddleParticipant(slug, h.id, p.handle).catch(fail)}>restart</button>
              )}
              {/* What it runs on now: "Claude · account B · Opus · high" (the account only with two or more). */}
              {!human && (() => { const runs = seatChoiceText(p, providers, accounts, false); return runs ? <span className="hd-p-runs">{runs}</span> : null; })()}
            </div>
            <span className="hd-p-cost" title={human ? undefined : `How much of your 5-hour window @${p.handle} used in this huddle${p.liveCostUsd
              ? `. It is in the middle of a turn: every step re-reads the whole conversation, so this climbs while @${p.handle} works and settles when the turn ends`
              : ""}`}>
              {human ? "" : planPct(memberPlan(p, rate))}
            </span>
            {!human && (
              <button className="icon-btn tiny hd-p-more" aria-expanded={open} aria-label={`${open ? "Hide" : "Show"} more about @${p.handle}`}
                title={open ? "Less" : "More"} onClick={() => toggleMore(p.handle)}>
                {open ? <ChevronDownIcon size={12} /> : <ChevronRightIcon size={12} />}
              </button>
            )}
            {open && !human && (
              <div className="hd-p-detail">
                {(role || p.handle === "main" || h.host === p.handle || p.lead || (p.kind === "agent" && p.canEdit)) && (
                  <div className="hd-p-pills">
                    {role && <span className="hd-p-role">{role}</span>}
                    {p.handle === "main" && <span className="pill lead">{h.host ? "at the desk" : "in charge"}</span>}
                    {h.host === p.handle && <span className="pill host" title={`Runs the huddle: hands out the tasks, accepts the hand-ins and asks the one at the desk only for decisions and the final report`}>runs it</span>}
                    {p.lead && p.handle !== "main" && h.host !== p.handle && <span className="pill lead">lead</span>}
                    {p.kind === "agent" && p.canEdit && <span className="pill" title="Works in its own copy of the folder and hands its changes in">changes files</span>}
                  </div>
                )}
                <div className={`hd-p-st ${st}`}>
                  <span className="hd-p-st-text" title={detail}>{activity}</span>
                  {!closed && p.kind === "agent" && !p.canEdit && (
                    <button className="link-btn hd-redo" title={`Let @${p.handle} change files: it gets its own copy of the folder and hands its changes in for you or the one at the desk to accept`}
                      onClick={() => api.allowHuddleChanges(slug, h.id, p.handle).catch(fail)}>let it change files</button>
                  )}
                </div>
                <div className="hd-p-meta">
                  <span className="hd-p-actions">
                    {closed ? (
                      <span className={`hd-mode ${p.mode}`}>{modeLabel(p.mode)}</span>
                    ) : (
                      <Select ariaLabel={`@${p.handle} mode`} className="roster-select hd-mode-select" value={p.mode} options={MODE_OPTIONS}
                        onChange={(v) => setMode(p, v)} />
                    )}
                  </span>
                  {!!p.contextTokens && (
                    <span className={`hd-ctx${big ? " big" : ""}`}
                      title={`Conversation size the AI re-reads every step. Bigger = each step costs more.${big ? " This one is large." : ""}`}>
                      {contextText(p.contextTokens)}
                    </span>
                  )}
                  {!closed && p.status !== "stopped" && (
                    <button className="btn small ghost hd-p-stop" title={`Stop @${p.handle}`}
                      onClick={() => api.stopHuddleParticipant(slug, h.id, p.handle).catch(fail)}>Stop</button>
                  )}
                </div>
              </div>
            )}
          </div>
        );
      })}
    </section>
  );
}

/** The pinned findings checklist; the user can pin and resolve too. */
function Findings({ slug, huddle: h, handles, onError }: { slug: string; huddle: Huddle; handles: string[]; onError: (m: string) => void }) {
  const [text, setText] = useState("");
  const closed = h.status === "closed";
  const by = [...new Set(h.findings.map((f) => f.by))];
  const open = h.findings.filter((f) => f.status === "open").length;
  const add = async () => {
    if (!text.trim()) return;
    try {
      await api.huddleFindings(slug, h.id, "add", { text: text.trim() });
      setText("");
    } catch (e) {
      onError((e as Error).message);
    }
  };
  return (
    <section>
      <h3>Finds{h.findings.length > 0 && <span className="hd-cap">{open} open</span>}</h3>
      {by.length > 0 && <div className="hd-pinned muted small">pinned by {by.map((b) => `@${b}`).join(", ")}</div>}
      {!h.findings.length && <div className="muted small">Nothing pinned yet. What needs fixing is pinned here.</div>}
      {h.findings.map((f) => (
        <label key={f.id} className={`hd-chk${f.status === "resolved" ? " done" : ""}`} title={f.resolvedBy ? `resolved by @${f.resolvedBy}` : `pinned by @${f.by}`}>
          <input type="checkbox" checked={f.status === "resolved"} disabled={closed || f.status === "resolved"}
            onChange={() => api.huddleFindings(slug, h.id, "resolve", { id: f.id }).catch((e) => onError(e.message))} />
          <span><MentionText text={f.text} handles={handles} /></span>
        </label>
      ))}
      {!closed && (
        <input className="hd-add-finding" value={text} placeholder="Pin a finding…" onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); add(); } }} />
      )}
    </section>
  );
}

/** + Add teammate: one roster line added to the live huddle. */
function AddAgent({ slug, huddle: h, preset = "qa", onDone, onError }: { slug: string; huddle: Huddle; preset?: string; onDone: () => void; onError: (m: string) => void }) {
  const presets = usePresets(slug);
  const [draft, setDraft] = useState<RosterDraft>(() => rosterDraft([{ preset }]));
  const [busy, setBusy] = useState(false);
  const room = h.maxParticipants - members(h).length;
  const size = draft.rows.reduce((n, r) => n + (r.count ?? 1), 0);
  const err = !draft.rows.length ? "Pick a role." : draft.rows.some((r) => !r.preset && !r.role?.trim()) ? "Name the custom role."
    : size > room ? `Room for ${room} more (max ${h.maxParticipants}).` : null;
  const add = async () => {
    if (busy || err) return;
    setBusy(true);
    try {
      for (const { key: _k, ...e } of draft.rows) await api.addHuddleParticipants(slug, h.id, { ...e, focus: e.focus?.trim() || undefined });
      onDone();
    } catch (e) {
      onError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="huddle-add">
      <RosterEditor presets={presets} draft={draft} setDraft={setDraft} tickets={[]} hostId={h.hostTicket} max={DEFAULT_MAX} onEnter={add} disabled={busy} hideMain />
      <div className="huddle-card-actions">
        <span className="muted small">{err ?? (h.status === "live" ? "They start right away." : "They start when you resume the huddle.")}</span>
        <span className="spacer" />
        <button className="btn small" onClick={onDone}>Cancel</button>
        <button className="btn primary small" onClick={add} disabled={busy || !!err}>{busy ? "Adding…" : "Add"}</button>
      </div>
    </div>
  );
}
