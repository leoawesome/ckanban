import type { BadgeReader } from "../schedules/jobBadges";
import { authorName, useOwnerName } from "../../hooks/botNames";
import { Fragment, memo, useEffect, useRef, useState, type ReactNode } from "react";
import { newestArtifact, safeHref, waitsForSlot, type SessionMessage, type Ticket } from "../../lib/api";
import { digestPreview } from "../huddle/huddleText";
import { ClockIcon, CloseIcon, ExternalIcon, EyeIcon, PinIcon } from "../../components/icons";
import { FollowUpChip } from "../ticket/FollowUpChip";
import { JobChip } from "../schedules/Jobs";
import { useBadge } from "../schedules/jobBadges";
import { KeyHint } from "../../components/KeyHint";
import { StallActions, stallWait } from "../../components/StallActions";
import { limitLabel } from "../usage/limitText";
import { DeviceChips } from "../helper/Needs";
import { SignInPauseChip } from "../browsers/SignInPause";
import { elapsed, fullTime, plainPreview, timeAgo } from "../../lib/time";
import { cardPlan } from "./cardPlan";
import { useNow } from "../../hooks/useNow";
import { clickAfterDone, doneClick } from "../../hooks/useSafeClear";
import { clearArrival, useArrival } from "./arrivals";
import { useCardResult } from "./useCardResult";
import { watchMotion } from "./cardMotion";
import { FolderShareNote } from "./FolderShareNote";
import { SameFilesChip } from "./SameFilesChip";
import { BigChangeChip } from "./BigChangeChip";
import { FixChecksRow } from "../ticket/FixChecks";
import { bigChangeOf } from "./bigChange";
import { sameFilesOthers } from "./sameFiles";
import { TagChip } from "./Tags";
import { IdeasChip } from "../ideas/IdeasChip";
import { aiWaitLine, cardFamily, cardNote, folderShareText, folderWaitPill, familyLineText, featureUnderWay, partChip, cardHuddleLine, HUDDLE_WAIT, waitsForHuddle, HUDDLE_WORKING, huddleLineText, familyWorkingNames, finishMark, foldChips, previewShown, taskCount, tryLine, signInError, stepAge, stepsShown, stepsText, withoutBold, type FinishMark } from "./cardState";
import { snoozedText } from "../../lib/snooze";
import { boardColumnOf, saysSnoozed } from "./columns";
import { ASKED_IN_WORDS, runFailed } from "./attentionGoal";
import { askLine } from "../../lib/askLine";
import { failedLine } from "../../lib/failedLine";
import { messageLine, needAction, needKind, waitsWhereItWorks } from "./needMe";
import { usePhone } from "../../hooks/usePhone";
import { ChatTeammate, ClaudeFace } from "../chat/ConvTurn";
import type { AvatarMood } from "../avatar/avatarLook";
import { finishMood, isThinkingLine, runMood } from "../avatar/avatarMood";
import { ticketProvider } from "../../hooks/useProviders";
import { machine } from "../../lib/host";
import { ModelWarningChip, ticketModelWarning } from "../ticket/ModelWarning";
import { CarrySheet } from "../ticket/CarrySheet";
import { replyText } from "../ticket/simplifyText";
import { CardFoot, RowFace } from "./CardFoot";
import { ShareStrip, WaitingButton, WaitingLines } from "../share/CardShare";
import { useShareOf } from "../share/store";
import { cardDesk, deskWho } from "../ticket/deskView";
import { timeBar } from "./finishTime";

/** The reason of a main ticket's plan that stopped on its own question (data/src/index/attention.rs). */
const STUCK_ON_QUESTIONS = "there are questions for you";

/**
 * The card's 📌 button: Pin to top, or Unpin on a pinned card. Desktop shows it on hover and focus (always on a pinned
 * card); a phone shows it only on a pinned card (Unpin), 40px to tap. A press never opens the card or picks it up.
 */
function PinButton({ pinned, onPin }: { pinned: boolean; onPin: (on: boolean) => void }) {
  const label = pinned ? "Unpin" : "Pin to top";
  const stop = (e: { stopPropagation: () => void }) => e.stopPropagation();
  return (
    <button type="button" className="icon-btn card-pin" aria-label={label} aria-pressed={pinned} title={`${label} (P)`}
      onClick={(e) => { e.stopPropagation(); onPin(!pinned); }} onPointerDown={stop} onMouseDown={stop} onTouchStart={stop}
      onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") e.stopPropagation(); }}>
      {pinned ? <CloseIcon size={14} /> : <PinIcon size={14} />}
    </button>
  );
}

/** Live running time: ticks every second for the first minute, then every 30s. */
export function Elapsed({ since, sep = true }: { since: string; sep?: boolean }) {
  const [now, setNow] = useState(Date.now);
  const fresh = now - new Date(since).getTime() < 60_000;
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), fresh ? 1000 : 30_000);
    return () => clearInterval(timer);
  }, [fresh]);
  return <span className="badge-time" title={`Started ${fullTime(since)}`}>{sep && <span className="badge-sep"> · </span>}{elapsed(since, now)}</span>;
}

/** Time since a running card's last step: ticks every second for the first minute, then every 15s. */
function useStepAge(at: string | null | undefined) {
  const [now, setNow] = useState(Date.now);
  const age = stepAge(at, now);
  const fresh = !!age && now - Date.parse(at!) < 60_000;
  useEffect(() => {
    if (!at) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), fresh ? 1000 : 15_000);
    return () => clearInterval(timer);
  }, [at, fresh]);
  return age;
}

/** mood: Claude's face in that mood in place of the spinner (a huddle's helpers keep the spinner: no one face for them);
 *  "plain": words and time only (the open ticket's header, where the chat's avatar ring already shows Claude working). */
function workingBadge(label: string, since?: string | null, title = label, mood?: AvatarMood | "plain") {
  // The label hides in a phone's ticket header (just the face and time there); the title keeps it.
  const mark = mood === "plain" ? null : mood ? <ClaudeFace mood={mood} size={20} /> : <span className="spinner" />;
  return (
    <span className={`badge running${mood === "plain" ? " plain" : ""}`} title={title}>
      {mark}{mark && " "}<span className="badge-label">{label}</span>{since && <Elapsed since={since} />}
    </span>
  );
}

// Whether each ticket was working when last drawn, and the mark its last run left. Kept outside the components:
// a card that finishes usually moves column, which mounts a new Card.
const seenWorking = new Map<string, boolean>();
const finished = new Map<string, { mark: FinishMark; until: number }>();
const FINISH_MS = 2400;
const ASKS = new Set(["questions", "proposal", "reply"]);

/** Forget the tickets no longer on the board (deleted, another board shown), so these maps don't only grow. */
export function pruneCardMemory(count: number, idsNow: () => { has: (id: string) => boolean }) {
  // Cheap check first: run the full pass only once the map holds clearly more than the list.
  if (seenWorking.size <= count + 200) return;
  const ids = idsNow();
  for (const id of seenWorking.keys()) if (!ids.has(id)) seenWorking.delete(id);
  for (const id of finished.keys()) if (!ids.has(id)) finished.delete(id);
}

/**
 * For a moment after a run ends (working turns false), the mark it leaves: Claude's done, failed or waiting face (✓, ✕ or !
 * in its corner from 24px up), shown in place of the working face.
 * Null the rest of the time, on first load (nothing was seen running), and in place of "Finished" while the ticket asks
 * for something: its own status says that. Looked at on every draw, as the question can arrive after the end of the run.
 */
export function useFinishMark(working: boolean, t: Ticket): FinishMark | null {
  const [, rerender] = useState(0);
  const now = Date.now();
  if (working) finished.delete(t.id);
  else if (seenWorking.get(t.id)) finished.set(t.id, { mark: finishMark(t), until: now + FINISH_MS });
  seenWorking.set(t.id, working);
  let f = finished.get(t.id);
  if (f && f.until <= now) {
    finished.delete(t.id);
    f = undefined;
  }
  useEffect(() => {
    if (!f) return;
    const timer = setTimeout(() => rerender((n) => n + 1), f.until - Date.now() + 20);
    return () => clearTimeout(timer);
  }, [f]);
  if (f?.mark.tone === "ok" && ASKS.has(t.attention?.kind ?? "")) return null;
  return f?.mark ?? null;
}

export function finishBadge(m: FinishMark) {
  return <span className={`badge finish ${m.tone}`} role="status"><span className="finish-icon" aria-hidden><ClaudeFace mood={finishMood(m)} size={20} /></span> {m.label}</span>;
}

/** Badge text plus a shorter form that a phone's ticket header shows instead (styles.css picks one). */
function twoLabels(long: string, short: string) {
  return <><span className="badge-label">{long}</span><span className="badge-short">{short}</span></>;
}

// Shown by the badge already, so the activity line would only repeat it.
/** A live line that says nothing yet ("Starting…", a thinking line): cards and the phone details sheet leave it out. */
export const quietActivity = (a: string) => a === "Starting…" || isThinkingLine(a);

/** The panel header's pill while the ticket's own huddle works: "Huddle working", its counts in the tooltip. */
export function huddleBadge(t: Ticket) {
  return workingBadge(HUDDLE_WORKING, null, huddleLineText(t.huddleLine ?? { working: 0, helpers: 0, findings: 0 }));
}

/** face false: the open ticket's header, where "Replying · 54s" shows no face (the chat's avatar ring is Claude working). */
export function outcomeBadge(t: Ticket, face = true) {
  if (waitsForSlot(t)) return <span className="badge queued" title="Your reply starts when the other ticket is done with the folder">Queued</span>;
  if (waitsForHuddle(t)) return <span className="badge wait">{HUDDLE_WAIT}</span>;
  if (t.status === "in_progress") return workingBadge("Running", t.runStartedAt, undefined, face ? runMood(t.lastActivity) : "plain");
  if (t.running) return workingBadge("Replying", t.runStartedAt, undefined, face ? runMood(t.lastActivity) : "plain");
  if (t.error?.startsWith("corrupt")) return <span className="badge failed">Corrupt file</span>;
  // Done means accepted: an old outcome there doesn't ask anything of the user.
  if (t.status === "done") return null;
  switch (t.outcome) {
    case "blocked": return <span className="badge blocked">Blocked</span>;
    case "needs_input": return <span className="badge blocked" title="Needs your input">{twoLabels("Needs your input", "Your input")}</span>;
    case "failed": return <span className="badge failed">Failed</span>;
    case "stopped": return <span className="badge stopped">Stopped</span>;
    case "limit": {
      return <span className="badge limit" title={t.limit && !t.limit.resetAt ? limitLabel(t) : t.limit?.message ?? t.error ?? limitLabel(t)}>{twoLabels(limitLabel(t), "Limit hit")}</span>;
    }
    case "done": return t.status === "review" ? <span className="badge ok" title="Ready for review">{twoLabels("Ready for review", "Review")}</span> : null;
    default: return null;
  }
}

/** Who wrote the card's last message: huddle digests aren't the user's; Claude's are under the name the user gave it. */
function lastWho(m: SessionMessage, claude: string): string {
  if (m.from === "huddle") return "Huddle";
  if (m.from === "automation") return "Automation";
  return m.role === "user" ? "You" : claude;
}

const stop = (e: { stopPropagation: () => void }) => e.stopPropagation();

/** The one button of a card that waits for the user. It only presses itself: its click, pointer and keys don't reach the card (no open, no drag). */
function NeedButton({ ticket, need }: { ticket: Ticket; need: { open: () => void; done?: () => void } }) {
  const act = needAction(ticket);
  const run = () => { clearArrival(ticket.id); (act.done && need.done ? need.done : need.open)(); };
  return (
    <button className={`btn small card-act${act.done ? "" : " primary"}`} onPointerDown={stop} onKeyDown={stop}
      onClick={(e) => { e.stopPropagation(); (act.done ? doneClick : clickAfterDone)(run); }}>{act.label}</button>
  );
}

/** Its own run works. A main ticket stays "in_progress" while only its tasks work, so there the live run decides. */
export function cardOwnWorking(ticket: Ticket) {
  return (ticket.status === "in_progress" && !ticket.main && !ticket.snoozed && !waitsForSlot(ticket) && !waitsForHuddle(ticket)) || !!ticket.running;
}

/**
 * queued: 1-based place in the queue (status `ready`, or a reply waiting for the folder). held: a pending daemon restart holds it.
 * PR, huddle and linked tickets show only in the ticket panel, not on the card.
 * limit: the board's slug and error toast, for the usage-limit buttons ("Continue now", auto-continue) and a stalled
 * run's Stop / Keep waiting / Restart.
 */
/**
 * One board card. Planning, In Progress and Need me share one layout: title and time, one update or question, then one
 * line with the teammate, one status and the button (CardFoot). Backlog and Done are rows: title, tags, and a face
 * (Backlog, when it isn't the board's usual teammate) or the time (Done). Chips that ask for attention add a line.
 * Memoised: a live update redraws only the cards whose ticket (or props) changed.
 */
export const Card = memo(function Card({ a11yId, ticket, onClick, dragging, queued, held, limit, jobs, onOpenJobs, via, onPin, onOpenTicket, need, onBack, onTag, usual }: {
  /** Board cards on a computer: a click on a tag shows only that tag. */
  onTag?: (tag: string) => void;
  /** In the Tracking row: its one button, Bring back (Tracking only off) or Unsnooze. */
  onBack?: () => void;
  /** A card that waits for the user (Need me, or waitsWhereItWorks): its one button (open: Answer/Open, done: Mark done). */
  need?: { open: () => void; done?: () => void };
  /** The board's usual teammate: a Backlog row shows a face only for another one. Missing: not known yet, no face. */
  usual?: string;
  /** Board cards: id prefix of the title (`-title`) and status lines (`-turn`, `-line`, `-facts`, `-meta`) the card is labelled by. */
  a11yId?: string;
  ticket: Ticket; onClick?: () => void; dragging?: boolean; queued?: number; held?: boolean;
  limit?: { slug: string; onError: (msg: string) => void };
  /** The board's one-time jobs: "N scheduled" when this ticket scheduled some; onOpenJobs opens them. */
  jobs?: BadgeReader;
  onOpenJobs?: (ticketId: string) => void;
  /** Opens another ticket (the "Same files" popover's "Open that ticket"). */
  onOpenTicket?: (id: string) => void;
  /** A board search found this card through one of its tool tickets: that ticket's title. */
  via?: string;
  /** Board cards: pin (true) or unpin the ticket; the 📌 button shows when given (not on Done cards). */
  onPin?: (on: boolean) => void;
}) {
  const phone = usePhone();
  const ownWorking = cardOwnWorking(ticket);
  // A main ticket with a step, or a ticket of its feature working: one card for the feature (working line, "7 of 16
  // steps", family cost).
  const { fc, busy: familyBusy, familyWorks, working, att, doneHint } = cardFamily(ticket, ownWorking);
  const underWay = featureUnderWay(ticket, familyWorks) && !waitsForHuddle(ticket);
  // One status pill, and only when it says something the card doesn't: its own huddle working on it hides a stale
  // Blocked or Failed, and a running card's spinner and time sit in the muted line instead of a Running pill.
  // Waiting for the folder wins over the feature's working look: a user's card whose task waits isn't working yet.
  const folderWait = folderWaitPill(ticket);
  const badge = att || ticket.huddleBusy ? null
    : folderWait ? <span className="badge wait" title={folderWait.title}>{folderWait.text}</span>
    : familyBusy ? null
    : queued && !working ? (held
      ? <span className="badge queued" title="The board restarts soon; this ticket starts right after">Waits for restart</span>
      : <span className="badge queued" title="Starts as soon as nothing else holds it back (another ticket editing the folder, or a restart)">Queued · #{queued}</span>)
    : ownWorking || underWay || (ticket.outcome === "limit" && ticket.desk) ? null : outcomeBadge(ticket);
  // What woke a follow-up's run ("The board restarted"), said before what it does now.
  const wokeBy = ownWorking ? ticket.followUpRun?.event : undefined;
  const nowLine = ticket.lastActivity && !quietActivity(ticket.lastActivity) ? withoutBold(ticket.lastActivity) : null;
  const showActivity = ownWorking && (nowLine || wokeBy);
  // Claude's own "did X, next is Y" line, above the live line; muted once its run is over.
  const note = cardNote(ticket, ownWorking);
  // Its own huddle working while its own run isn't: the blue edge of a working card ("Needs you" wins).
  const huddleLine = cardHuddleLine(ticket, { working, needsYou: !!att });
  // How long since the run's last step; amber and a slower spinner once it has been quiet for 3 minutes.
  const step = useStepAge(ownWorking ? ticket.lastActivityAt : null);
  const quiet = ownWorking && !!step?.quiet;
  // Without the run's result line, as in the chat; a reply of nothing else is no message.
  const told = ticket.session?.lastMessage;
  const words = told?.role === "assistant" ? replyText(told.text) : told?.text;
  const last = told && words ? { ...told, text: words } : undefined;
  const ai = ticketProvider(ticket);
  const owner = deskWho(ticket, ai);
  const names = useOwnerName(), handle = names(owner);
  const sits = handle && !names.waiting?.(owner) ? authorName(names, owner) : "Reply";
  const done = ticket.status === "done";
  // The tile it shows in decides its layout: a simple row in Backlog and Done, a card in the others.
  const column = boardColumnOf(ticket);
  const row = column === "backlog" || column === "done";
  // Made by a schedule while its AI couldn't run: it waits in Ready, and its card says why.
  const aiWait = aiWaitLine(ticket, ownWorking);
  // 📌 Pinned: the dark card at the top of its column (Done unpins it).
  const pinned = !!ticket.pinnedAt && !done;
  // A phone shows the button only on pinned cards (Unpin); pinning is in the ticket's ⋯ menu there.
  const pinBtn = onPin && !dragging && !done && (!phone || pinned);
  // Claude Code's own "Not logged in" isn't Claude's last word: a red chip says what to do instead (nothing on Done).
  const signIn = !!last && last.role !== "user" && signInError(last.text);
  // The host has paused between turns. Save the finish mark for when the room closes.
  const ended = useFinishMark(ownWorking || waitsForHuddle(ticket), ticket);
  const finish = underWay ? null : ended;
  // Claude just moved it here: a fading ring, then a "new" dot until hovered or opened.
  const arrival = useArrival(ticket.id);
  // A Done row says when it was finished; its last message can be much older or newer.
  const lastAt = row && done && ticket.doneAt ? ticket.doneAt : ticket.session ? ticket.session.lastMessage?.at || ticket.session.updatedAt : row && done ? ticket.updatedAt : null;
  // The shared 30s ticker only for a card with something to time: its "Your turn" pulse, or a "5m ago" under a day old.
  // Older ones read "3d ago" and change at most once a day: the shared hourly ticker keeps them moving.
  const showsAgo = !!lastAt && !working && !(ownWorking && ticket.runStartedAt);
  const timed = working && !!(ticket.finishTime?.by || fc?.finish || fc?.finishAll);
  const now = useNow(att || timed || ticket.snoozed || (showsAgo && Date.now() - Date.parse(lastAt!) < 86_400_000) ? true : showsAgo ? "hourly" : false);
  // The desk: who sits here, one word, the count of its steps (a main ticket's tasks while it has none of its own).
  // Shared by link: a frame and a strip; a person's message shows whole, with Send.
  const shared = useShareOf(limit?.slug ?? "", ticket.id);
  const personWaits = !!shared?.waiting.length && !done;
  const desk = cardDesk(ticket, ai, { now, works: !ownWorking && familyWorks && !att ? (fc?.line ? familyLineText(fc.line, fc) : "its tasks work") : null, tasks: fc ? taskCount(fc) : null });
  const bar = timed ? timeBar(ticket, Date.now(), !!att) : null;
  const [picking, setPicking] = useState(false);
  // What the last run says now behaves differently (or a warning that it named nothing), under its last message.
  // Changes the runs left alone because the ticket didn't ask for them: "N ideas", each one tap from a Backlog ticket.
  // Keep pending checks mounted when the last open idea is marked before chat replies.
  const ideas = !!limit && !!ticket.ideas?.length;
  const tryIt = tryLine(ticket, ownWorking || underWay || !!huddleLine, column);
  const artifact = newestArtifact(ticket);
  const artifactHref = safeHref(artifact?.url);
  const hasJobs = useBadge(jobs, ticket.id);
  // Chips that need no action: at most two, the rest fold into "+N".
  const extras: { key: string; node: ReactNode; label: string }[] = [];
  if (ticket.source?.url) extras.push({ key: "source", label: `From ${ticket.source.provider}`, node: (
    <a className="badge pr" href={safeHref(ticket.source.url)} target="_blank" rel="noreferrer" title={`Open ${ticket.source.label} in ${ticket.source.provider}`}
      onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
      {ticket.source.provider} <ExternalIcon size={12} />
    </a>
  ) });
  if (artifact && artifactHref) extras.push({ key: "artifact", label: `Artifact: ${artifact.label}`, node: (
    <a className="badge artifact" href={artifactHref} target="_blank" rel="noreferrer" title={artifact.label === "claude.ai artifact" ? "Open claude.ai artifact" : `Open ${artifact.label} (claude.ai artifact)`}
      aria-label={`Open artifact: ${artifact.label}`} onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
      <ExternalIcon size={12} /> artifact
    </a>
  ) });
  const folded = foldChips(extras);
  const hiddenLabels = extras.slice(folded.shown.length).map((x) => x.label);
  // A pinned model that is older than the newest of its family, or that Claude said is gone (nothing on Done).
  const modelWarn = ticketModelWarning(ticket);
  const signInChip = signIn && !done && <span className="badge failed sign-in" title={last!.text}>Sign-in needed</span>;
  const workingNames = fc ? familyWorkingNames(fc) : [];
  const used = fc ? fc.plan : ticket.planUsed;
  const planFact = cardPlan(used, ai);
  const facts: { key: string; node: ReactNode }[] = [];
  // While only its tasks work, its own chat's step is old news: the update line names the task, the words and the bar count tasks.
  const taskProgress = fc && !att && working && (desk.state === "plain" || (desk.state === "working" && (!ownWorking || (!ticket.desk?.step && !ticket.stalled)))) && taskCount(fc).total
    ? stepsText(fc) : null;
  if (fc && !taskProgress && stepsShown(fc)) facts.push({ key: "steps", node: (
    <span title={workingNames.length ? `Working now:\n${workingNames.join("\n")}` : "No task is working now"}>{stepsText(fc)}</span>
  ) });
  if (planFact) facts.push({ key: "plan", node: (
    <span className={`card-plan${planFact.share >= 10 ? " hi" : ""}`}
      title={`${fc ? "This feature including its tasks" : "This ticket"} used ${planFact.label}${planFact.weekly}. ${ai === "codex" ? "From Codex's own plan reports." : "Estimated from activity including huddles on this " + machine() + "."}${planFact.extra}`}>
      {planFact.label}
    </span>
  ) });

  const cardTime = ownWorking && ticket.runStartedAt ? <Elapsed since={ticket.runStartedAt} sep={false} />
    : lastAt && !working && column !== "backlog" ? <time dateTime={lastAt} title={fullTime(lastAt)}>{row ? timeAgo(lastAt).replace(/ ago$/, "") : timeAgo(lastAt)}</time> : null;
  const factsLine = facts.length > 0 && (
    <span className="card-facts" id={a11yId && `${a11yId}-facts`}>
      {facts.map((f, i) => <Fragment key={f.key}>{i > 0 && <span className="card-facts-sep" aria-hidden> · </span>}{f.node}</Fragment>)}
    </span>
  );
  // A stuck plan: the card's line says so and why, so the chip is left out. The chip stays where no line does: a row,
  // another wait first, its own run or a task at work. Stopped by its own question, the card shows the question
  // (snoozed: as any snoozed question), so it never says "stuck" too.
  const planStuck = ticket.plan?.state === "stuck";
  const planAsks = planStuck && ticket.plan!.reason === STUCK_ON_QUESTIONS && (att ?? ticket.snoozed?.attention)?.kind === "questions";
  const stuckWhy = planStuck ? ticket.plan!.reason ? `Stuck: ${ticket.plan!.reason}` : "Plan stuck" : null;
  const stuckLine = !row && !planAsks && (att ? att.label === "Plan stuck" : !working) ? stuckWhy : null;
  const saysStuck = !!stuckLine || planAsks || (underWay && !att && !!fc?.line?.text.startsWith("Stuck: "));
  // A main ticket's plan runs in the background: its card shows In progress instead, unless it stopped.
  const planPill = ticket.plan && ticket.plan.state !== "done" && !(planStuck && saysStuck) && !(ticket.main && (ticket.plan.state === "running" || ticket.plan.state === "finishing")) && (
    <span className={`badge plan ${ticket.plan.state}`} title={stuckWhy ?? "This ticket's plan runs its tasks"}>
      Plan {ticket.plan.state === "finishing" ? "final check" : ticket.plan.state}
    </span>
  );
  // A sub-feature's "Part of …" or a shown task's "Task of …" chip on top.
  const part = partChip(ticket);
  // Its work (its own run or its tasks') runs in the board's folder together with other tickets' (board setting "One
  // ticket at a time in my folder" off). A main ticket shares through its tasks while not running itself.
  const share = !done ? ticket.folderShare : null;
  const shareChip = share && share.others > 0 && (
    <span className="badge share" title="These tickets change files in the same folder at the same time. To make them take turns, turn on “One ticket at a time in my folder” in Board settings.">
      {folderShareText(share.others)}
    </span>
  );
  // Its copy changes files another active ticket's copy changes too (worked out in the background).
  const sameFiles = sameFilesOthers(ticket).length > 0;
  // Its change is past the board's review limit (measured after each run).
  const bigChange = !!bigChangeOf(ticket);
  // Keep the Done button above details that appear on hover so it stays under the pointer.
  const followUp = limit && ticket.followUp && (
    <FollowUpChip slug={limit.slug} ticket={ticket} onError={limit.onError} disabled={dragging} />
  );
  // The card's one status, in the bottom line: Sign-in needed, the end-of-run mark, what the teammate does now, the
  // kind chip of a card that waits for the user (also while it works), a badge ("Queued · #2"), else the desk's own word ("Waiting"). A row has no bottom line unless its
  // teammate is at work or rests.
  // In the Tracking row nothing asks for the user: no status but work under way (a meeting) or until when it is snoozed, only the follow-up.
  const quietRow = column === "tracking";
  const atWork = desk.state === "working" || desk.state === "meeting" || (desk.state === "resting" && !att);
  const waitsHere = !!att && waitsWhereItWorks(ticket, column);
  const kind = column === "review" || waitsHere ? needKind(ticket) : null;
  const rests = quietRow && saysSnoozed(ticket) ? ticket.snoozed : null;
  const status = rests ? <span className="badge stopped">{snoozedText(rests.until, now)}</span> : quietRow ? null : signInChip || (finish ? finishBadge(finish) : atWork && !waitsHere && !personWaits ? null
    : kind ? <><span className={`need-kind ${kind.tone}`}>{kind.text}</span>{(desk.state === "choose" || desk.state === "resting") && desk.note && <span> {desk.note}</span>}</>
    : badge) || null;
  const foot = !row || (column === "backlog" && atWork);
  // What the bottom line had no room for goes in the chips under it.
  const pill = (!foot ? status : !status && !quietRow && badge && desk.state !== "meeting" ? badge : null) || shareChip || planPill || null;
  // Something on this card moves (a face, spinner, pulse, the arrival ring): watched so its motion
  // pauses while it is off screen or under the open ticket (cardMotion.ts). Generous on purpose: a card left out
  // only keeps moving where nobody sees it, as before.
  const moving = arrival.ring || !!finish || (!done && (desk.state === "working" || desk.state === "resting" || desk.state === "choose" || working || ownWorking || !!huddleLine
    || !!ticket.huddleBusy || familyBusy || !!ticket.terminalOpen || fc?.line?.tone === "work"));
  const ref = useRef<HTMLElement>(null);
  const onDelivered = useCardResult(ticket, dragging ? undefined : limit?.slug, ref);
  useEffect(() => (moving && ref.current ? watchMotion(ref.current) : undefined), [moving]);
  const line = [wokeBy && `${wokeBy}.`, nowLine].filter(Boolean).join(" ");
  const activity = showActivity ? (
    // Keyed on the text, so each new step fades in instead of swapping.
    <div key={line} id={a11yId ? `${a11yId}-line` : undefined} className="card-activity" title={step ? `${line}\n${step.quiet ? "No new step" : "Last step"} ${step.text} ago` : line}>
      <span className="activity-text">{wokeBy && <b className="woke-by">{wokeBy}.</b>}{wokeBy && nowLine && " "}{nowLine}</span>
      {step && !(desk.state === "working" && ticket.stalled?.minutes) && <span className={`step-age${step.quiet ? " quiet" : ""}`}>{step.quiet ? ` · quiet for ${step.text}` : ` · ${step.text}`}</span>}
    </div>
  ) : null;
  // The task at work, in place of the feature's own last step; amber only when the server says a task is stuck or waits.
  const taskLine = underWay && !att && fc?.line ? (
    <div key={fc.line.text} id={a11yId ? `${a11yId}-line` : undefined} className="card-activity" title={workingNames.length > 1 ? `Working now:\n${workingNames.join("\n")}` : fc.line.text}>
      <span className={`activity-text${fc.line.tone === "work" ? "" : " warn"}`}>{familyLineText(fc.line, fc)}</span>
    </div>
  ) : null;
  // What it waits for in full, over the word. A main ticket's "with you" steps count as tasks of its own.
  const attWhy = att && stuckLine ? stuckLine : att?.kind === "limit" ? limitLabel(ticket) : att?.label;
  // The board already gets the open form in its session summary. A child's wait is a different conversation.
  const session: typeof ticket.session & { openForm?: { question: string }[] } | null | undefined = ticket.session;
  const question = att?.kind === "questions" && !att.step ? session?.openForm?.[0]?.question : undefined;
  // Asked in words: its last message, below, is the question.
  const asked = att?.kind === "questions" && ASKED_IN_WORDS.has(att.label) && !!last && !signIn;
  // What that message asks (its bold sentence) is the card's line, in place of how the message starts.
  const ask = last?.role === "assistant" && !signIn && (asked || att?.kind === "reply") ? askLine(last.text) : null;
  const needsDetail = question || !asked && att && desk.state === "needs" && desk.note && (att.kind === "blocked" || att.kind === "questions");
  const message = messageLine(ticket);
  // Why its own run failed; the red chip below says that it did.
  const failed = att && runFailed(ticket) ? failedLine(ticket.error) : "";
  const tasks = fc && taskProgress ? taskCount(fc) : null;
  const footDesk = tasks ? { ...desk, state: "working" as const, word: "Working", note: taskProgress!, edge: { steps: tasks.total, done: tasks.done, kind: "working" as const } } : desk;
  const stalled = !!limit && !dragging && stallWait(ticket);
  const action = dragging ? null
    : onBack ? <button type="button" className="btn small card-act" onClick={(e) => { e.stopPropagation(); onBack(); }} onPointerDown={stop} onKeyDown={stop}>{rests ? "Unsnooze" : "Bring back"}</button>
    : limit && desk.pick ? <button type="button" className="btn small primary card-act" onClick={(e) => { e.stopPropagation(); setPicking(true); }} onPointerDown={stop} onKeyDown={stop}>Pick</button>
    : personWaits ? <WaitingButton share={shared} ai={sits} onOpen={() => { clearArrival(ticket.id); onClick?.(); }} />
    : need ? <NeedButton ticket={ticket} need={need} />
    : stalled && foot ? <StallActions slug={limit.slug} ticket={ticket} onError={limit.onError} small secondary={false} /> : null;
  return (
    <ChatTeammate.Provider value={owner ? { handle: owner, name: sits } : null}>
    <article ref={ref}
      className={`card${row ? " is-row" : ""} ${dragging ? "dragging" : ""} ${done ? "is-done" : ""} ${queued && !working ? "is-queued" : ""} ${working || huddleLine ? "is-running" : ""} ${quiet ? "is-quiet" : ""} ${att ? `needs-you att-${att.kind}` : ""}${arrival.ring ? " just-arrived" : ""}${pinned ? " is-pinned" : ""}${pinBtn ? " has-pin" : ""}${pinBtn && phone ? " pin-phone" : ""}${shared ? " is-shared" : ""}`}
      onClick={() => { clearArrival(ticket.id); onClick?.(); }} onMouseEnter={arrival.isNew ? () => clearArrival(ticket.id) : undefined}>
      {shared && <ShareStrip share={shared} />}
      {pinBtn && <PinButton pinned={pinned} onPin={onPin} />}
      {pinned && <div className="card-pinned-label" aria-hidden><PinIcon size={12} /> Pinned</div>}
      {part && (
        <div className="card-part">
          <span className={`part-chip ${part.kind}`} title={part.kind === "sub"
            ? `A sub-feature of ${part.parent.title}: it keeps its own card, chat and tasks`
            : `A task of ${part.parent.title}, shown on the board`}>{part.text}</span>
        </div>
      )}
      <KeyHint inset className="card-keys" keys={doneHint && column === "review" ? "↵ open · P pin · M move · D done · Space drag" : `↵ open${done ? "" : " · P pin"} · M move · Space drag`} />
      <div className="card-head">
        <div className="card-main">
          <div className="card-title" title={ticket.title} id={a11yId && `${a11yId}-title`}>
            {arrival.isNew && <span className="arrived-dot" role="img" aria-label="New here" title="A teammate moved this card here" />}
            {ticket.tracking?.on && <span className="card-tracking" role="img" aria-label="Tracking only" title="Tracking only"><EyeIcon size={14} /></span>}
            {ticket.scheduleId && <span className="card-tracking" role="img" aria-label="Scheduled" title="Created by a schedule"><ClockIcon size={14} strokeWidth={1.8} /></span>}
            {ticket.title}
          </div>
          {!!ticket.tags?.length && (
            <div className="card-tags">
              {ticket.tags.map(name => <TagChip key={name} name={name} onClick={onTag && (() => onTag(name))} />)}
            </div>
          )}
        </div>
        {(cardTime || (row && !foot && factsLine)) && <div className="card-side">
          {cardTime && <span className="card-time">{cardTime}</span>}
          {row && !foot && factsLine}
        </div>}
        {column === "backlog" && !foot && desk.who && usual && desk.who !== usual && <RowFace who={desk.who} ai={ai} />}
      </div>
      {done && followUp}
      {part?.note && <div className="card-shown-note" title={part.note}>{part.note}</div>}
      {via && <div className="card-via" title={`Found in the step “${via}”`}>via {via}</div>}
      {/* A schedule's ticket waiting in Ready for its AI: the server's plain reason. */}
      {aiWait && (
        <div className="card-ai-wait" title={aiWait}><ClockIcon size={12} strokeWidth={1.8} /><span>{aiWait}</span></div>
      )}
      {personWaits ? <WaitingLines waiting={shared.waiting} id={a11yId && `${a11yId}-line`} /> : !aiWait && (message ? (
        <div className="card-last card-message" title={message} id={a11yId && `${a11yId}-line`}>{message}</div>
      ) : failed ? (
        <div className="card-note" title={failed} id={a11yId && `${a11yId}-line`}>{failed}</div>
      ) : stuckLine ? (
        <div className="card-note" title={stuckLine} id={a11yId && `${a11yId}-line`}>{stuckLine}</div>
      ) : needsDetail ? (
        <div className="card-note" id={a11yId && `${a11yId}-line`}>{question || attWhy || desk.note}</div>
      ) : tryIt && (!att || att.kind === "review") ? (
        <div className={`card-try${tryIt.warn ? " warn" : ""}`} title={tryIt.text}>
          {tryIt.warn ? tryIt.text : <><span className="card-try-label">Try this:</span> {tryIt.text}</>}
        </div>
      ) : row ? null : taskLine ? taskLine : note?.fresh && !att && !quiet ? (
        <div key={note.text} className="card-note fresh" title={note.text}>{note.text}</div>
      ) : activity && !att ? activity : last && !signIn && previewShown(column) ? (
        <div className={`card-last${ask ? " card-ask" : ""}`} title={last.text}>
          {(!desk.who || lastWho(last, sits) !== sits) && <span className={`who ${last.role}`}>{lastWho(last, sits)}: </span>}
          {ask ?? plainPreview(last.from === "huddle" ? digestPreview(last.text) : last.text)}
        </div>
      ) : note && !att ? <div className="card-note" title={note.text}>{note.text}</div> : null)}

      {foot && (
        <CardFoot desk={footDesk} quiet={quietRow && !atWork && !rests} ai={ai} bar={bar} status={status} action={action} onDelivered={onDelivered} id={a11yId && `${a11yId}-turn`}
          title={rests ? rests.attention.label : kind?.text === "Stopped" ? undefined : att ? attWhy : taskProgress ? workingNames.join(", ") : undefined}>
          {followUp}
          {factsLine}
        </CardFoot>
      )}
      {picking && limit && <CarrySheet slug={limit.slug} ticket={ticket} onClose={() => setPicking(false)} />}
      {(pill || modelWarn || ticket.needs?.length || ticket.devices || ticket.signInPause || (!foot && !done && followUp) || sameFiles || bigChange || ideas || hasJobs || ticket.terminalOpen || extras.length > 0) && (
        <div className="card-meta" id={a11yId && `${a11yId}-meta`}>
          {pill}
          <ModelWarningChip warning={modelWarn} />
          <DeviceChips ticket={ticket} />
          <SignInPauseChip ticket={ticket} />
          {!foot && !done && followUp}
          {sameFiles && <SameFilesChip ticket={ticket} onOpenTicket={onOpenTicket} disabled={dragging} />}
          {bigChange && <BigChangeChip slug={limit?.slug} ticket={ticket} onError={limit?.onError} disabled={dragging} />}
          {ideas && <IdeasChip slug={limit?.slug} ticket={ticket} onOpenTicket={onOpenTicket} onError={limit?.onError} disabled={dragging} />}
          {hasJobs && <JobChip badge={hasJobs} ticketId={ticket.id} onOpen={dragging ? undefined : onOpenJobs} />}
          {ticket.terminalOpen && <span className="badge running" title="This ticket's chat is open in a terminal"><span className="live-dot" /> In terminal</span>}
          {folded.shown.map((x) => <Fragment key={x.key}>{x.node}</Fragment>)}
          {folded.more > 0 && <span className="badge more-chips" title={hiddenLabels.join("\n")} aria-label={`${folded.more} more: ${hiddenLabels.join(", ")}`}>+{folded.more}</span>}
        </div>
      )}
      <FixChecksRow slug={limit?.slug} ticket={ticket} onError={limit?.onError} disabled={dragging} />
      {(share?.offer || share?.pending) && share.path && !dragging && <FolderShareNote path={share.path} offer={share.offer} pending={!!share.pending} />}
      {stalled && !foot && <StallActions slug={limit.slug} ticket={ticket} onError={limit.onError} small secondary={false} />}
    </article>
    </ChatTeammate.Provider>
  );
});
