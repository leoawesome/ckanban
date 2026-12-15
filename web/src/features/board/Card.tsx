import { Fragment, memo, useEffect, useRef, useState, type ReactNode } from "react";
import { newestArtifact, safeHref, waitsForSlot, type Job, type SessionMessage, type Ticket } from "../../lib/api";
import { digestPreview } from "../huddle/huddleText";
import { ClockIcon, CloseIcon, ExternalIcon, PinIcon } from "../../components/icons";
import { FollowUpChip } from "../ticket/FollowUpChip";
import { JobChip } from "../schedules/Jobs";
import { jobChip } from "../schedules/jobText";
import { KeyHint } from "../../components/KeyHint";
import { CapActions } from "../../components/CapActions";
import { capWait } from "../usage/capText";
import { LimitActions } from "../../components/LimitActions";
import { StallActions, stallWait } from "../../components/StallActions";
import { clockTime, limitLabel, limitWait } from "../usage/limitText";
import { accountSwapText, cardAccountLine, chromeLimitLabel, chromeWaitText } from "../claudeAccounts/accountsText";
import { DeviceChips } from "../helper/Needs";
import { SignInPauseChip } from "../browsers/SignInPause";
import { ImportantStar } from "../../components/StarToggle";
import { elapsed, fullTime, plainPreview, timeAgo } from "../../lib/time";
import { planOf, planPct } from "../../lib/plan";
import { useNow } from "../../hooks/useNow";
import { clearArrival, useArrival } from "./arrivals";
import { watchMotion } from "./cardMotion";
import { FolderShareNote } from "./FolderShareNote";
import { SameFilesChip } from "./SameFilesChip";
import { BigChangeChip } from "./BigChangeChip";
import { FixChecksRow } from "../ticket/FixChecks";
import { bigChangeOf } from "./bigChange";
import { sameFilesOthers } from "./sameFiles";
import { IdeasChip } from "../ideas/IdeasChip";
import { openIdeas } from "../ideas/ideasText";
import { aiWaitLine, attentionLabel, cardFamily, cardNote, folderShareText, folderWaitPill, familyLineText, partChip, cardHuddleLine, HUDDLE_WORKING, huddleLineText, familyWorkingNames, finishMark, foldChips, openedAt, overCap, previewShown, shouldPulse, tryLine, signInError, stepAge, stepsShown, stepsText, type FinishMark } from "./cardState";
import { boardColumnOf } from "./columns";
import { PlanLine } from "./PlanLine";
import { planLive, progressLine } from "./runPlan";
import { shapeChip } from "../chat/shapeText";
import { usePhone } from "../../hooks/usePhone";
import { ChatBot, ClaudeFace } from "../chat/ConvTurn";
import type { AvatarMood } from "../avatar/avatarLook";
import { attentionMood, finishMood, isThinkingLine, runMood, runWord } from "../avatar/avatarMood";
import { useBotName } from "../avatar/AvatarFace";
import { ticketProvider } from "../../hooks/useProviders";
import { machine } from "../../lib/host";
import { ModelWarningChip, ticketModelWarning } from "../ticket/ModelWarning";
import { TeammateChip } from "../team/TeammateChip";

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
 * Null the rest of the time, and on first load (nothing was seen running).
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
const quietActivity = (a: string) => a === "Starting…" || isThinkingLine(a);

/** The ticket's auto huddle: reviewing its work ("Auto huddle · reason"), or waiting for the board's one slot. */
export function autoHuddleChip(a: NonNullable<Ticket["autoHuddle"]>) {
  if (a.state === "waiting") {
    return <span className="badge queued" title={`Another ticket has this board's auto huddle; this one resumes when it ends. Reason: ${a.reason}`}>{twoLabels("Waiting for huddle slot", "Waiting")}</span>;
  }
  return (
    <span className="badge auto-huddle" title={`Claude started a review huddle (${a.template}) before landing: ${a.reason}`}>
      <span className="live-dot" /> Auto huddle<span className="ah-reason"> · {a.reason}</span>
    </span>
  );
}

/** The panel header's pill while the ticket's own huddle works: "Huddle working", its counts in the tooltip. */
export function huddleBadge(t: Ticket) {
  return workingBadge(HUDDLE_WORKING, null, huddleLineText(t.huddleLine ?? { working: 0, helpers: 0, findings: 0 }));
}

/** In Progress only because it waits for its auto huddle (no run right now). */
export const autoHuddleIdle = (t: Ticket) => !!t.autoHuddle && !t.running;

/** face false: the open ticket's header, where "Replying · 54s" shows no face (the chat's avatar ring is Claude working). */
export function outcomeBadge(t: Ticket, face = true) {
  if (autoHuddleIdle(t)) return autoHuddleChip(t.autoHuddle!);
  if (waitsForSlot(t)) return <span className="badge queued" title="Your reply starts when the other ticket is done with the folder">Queued</span>;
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
      // A ticket that needs Chrome waits for Chrome's account, whichever account new runs use.
      // "Waiting for A: it uses your Chrome", with "Waiting for A · starts 4:00" as its tooltip.
      const chrome = chromeWaitText(t);
      return <span className="badge limit" title={chromeLimitLabel(t) ?? t.limit?.message ?? t.error ?? limitLabel(t)}>{twoLabels(chrome ?? limitLabel(t), chrome ? `Waiting for ${t.claudeAccount!.name}` : "Limit hit")}</span>;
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

/**
 * queued: 1-based place in the queue (status `ready`, or a reply waiting for the folder). held: a pending daemon restart holds it.
 * PR, huddle, linked tickets and tags show only in the ticket panel, not on the card.
 * limit: the board's slug and error toast, for the usage-limit buttons ("Continue now", auto-continue) and a stalled
 * run's Stop / Keep waiting / Restart.
 */
/** The main card's working line (familyCard.line): the current step, Paused / Stuck / a step that needs you in amber, a failed step in red. */
function FamilyLineView({ line, fc, id }: { line: NonNullable<NonNullable<Ticket["familyCard"]>["line"]>; fc: NonNullable<Ticket["familyCard"]>; id?: string }) {
  const base = familyLineText(line, fc);
  const text = line.until ? `${base}, resumes at ${clockTime(line.until)}` : base;
  return (
    <div id={id} className={`card-family-line ${line.tone}`} title={text}>
      {line.tone === "work" && <ClaudeFace mood="working" size={20} />}
      <span className="activity-text">{text}</span>
    </div>
  );
}

/** One board card. Memoised: a live update redraws only the cards whose ticket (or props) changed. */
export const Card = memo(function Card({ a11yId, ticket, onClick, dragging, queued, held, limit, jobs, onOpenJobs, via, onPin, onOpenTicket }: {
  /** Board cards: id prefix of the title (`-title`) and status lines (`-turn`, `-line`, `-meta`) the card is labelled by. */
  a11yId?: string;
  ticket: Ticket; onClick?: () => void; dragging?: boolean; queued?: number; held?: boolean;
  limit?: { slug: string; onError: (msg: string) => void };
  /** The board's one-time jobs: "⏰ N scheduled" when this ticket scheduled some; onOpenJobs opens them. */
  jobs?: Job[];
  onOpenJobs?: (ticketId: string) => void;
  /** Opens another ticket (the "Same files" popover's "Open that ticket"). */
  onOpenTicket?: (id: string) => void;
  /** A board search found this card through one of its tool tickets: that ticket's title. */
  via?: string;
  /** Board cards: pin (true) or unpin the ticket; the 📌 button shows when given (not on Done cards). */
  onPin?: (on: boolean) => void;
}) {
  const phone = usePhone();
  const ownWorking = (ticket.status === "in_progress" && !waitsForSlot(ticket) && !autoHuddleIdle(ticket)) || !!ticket.running;
  // A main ticket with a step, or a ticket of its feature working: one card for the feature (working line, "7 of 16
  // steps", family cost). Its feature working shows the blue stripe too (cardFamily).
  const { fc, busy: familyBusy, familyWorks, working, att, doneHint } = cardFamily(ticket, ownWorking);
  // One status pill, and only when it says something the card doesn't: its own huddle working on it hides a stale
  // Blocked or Failed, and a running card's spinner and time sit in the muted line instead of a Running pill.
  // Waiting for the folder wins over the feature's working look: a user's card whose task waits isn't working yet.
  const folderWait = folderWaitPill(ticket);
  const badge = att || ticket.huddleBusy ? null
    : folderWait ? <span className="badge wait" title={folderWait.title}>{folderWait.text}</span>
    : familyBusy ? null
    : queued && !working ? (held
      ? <span className="badge queued" title="A daemon restart is pending; queued tickets start right after it">Waits for restart</span>
      : <span className="badge queued" title="Starts as soon as nothing else holds it back (another ticket editing the folder, or a restart)">Queued · #{queued}</span>)
    : ownWorking ? null : outcomeBadge(ticket);
  const showActivity = ownWorking && ticket.lastActivity && !quietActivity(ticket.lastActivity);
  // Claude's own "did X, next is Y" line, above the live line; muted once its run is over.
  const note = cardNote(ticket, ownWorking);
  // The run's live plan under the note: bar, "3 of 6" and the step on now; greyed with "N left open" after the run.
  const plan = ticket.status === "done" ? null : ticket.runPlan ?? null;
  const planLine = plan ? progressLine(plan, planLive(ticket, plan, ownWorking)) : null;
  // Its own huddle working while its own run isn't: a blue working line in place of the last message ("Needs you" wins).
  const huddleLine = cardHuddleLine(ticket, { working, needsYou: !!att });
  // How long since the run's last step; amber and a slower spinner once it has been quiet for 3 minutes.
  const step = useStepAge(ownWorking ? ticket.lastActivityAt : null);
  const quiet = ownWorking && !!step?.quiet;
  const last = ticket.session?.lastMessage;
  // The ticket's AI (its chat's once there is one): its name labels the last message and the note, its face is drawn
  // (ChatBot below). A ticket that hasn't picked one yet shows Claude, as before.
  const ai = ticketProvider(ticket);
  const claudeName = useBotName(ai);
  const done = ticket.status === "done";
  // Made by a schedule while its AI or "only A/B" account couldn't run: it waits in Ready, and its card says why.
  const aiWait = aiWaitLine(ticket, ownWorking);
  // 📌 Pinned: the dark card at the top of its column (Done unpins it).
  const pinned = !!ticket.pinnedAt && !done;
  // A phone shows the button only on pinned cards (Unpin); pinning is in the ticket's ⋯ menu there.
  const pinBtn = onPin && !dragging && !done && (!phone || pinned);
  // Claude Code's own "Not logged in" isn't Claude's last word: a red chip says what to do instead (nothing on Done).
  const signIn = !!last && last.role !== "user" && signInError(last.text);
  const finish = useFinishMark(ownWorking, ticket);
  // Claude just moved it here: a fading ring, then a "new" dot until hovered or opened.
  const arrival = useArrival(ticket.id);
  const lastAt = ticket.session ? ticket.session.lastMessage?.at || ticket.session.updatedAt : null;
  // The shared 30s ticker only for a card with something to time: its "Your turn" pulse, or a "5m ago" under a day old.
  // Older ones read "3d ago" and change at most once a day: the shared hourly ticker keeps them moving.
  const showsAgo = !!lastAt && !working && !(ownWorking && ticket.runStartedAt);
  const now = useNow(att || (showsAgo && Date.now() - Date.parse(lastAt!) < 86_400_000) ? true : showsAgo ? "hourly" : false);
  const pulse = shouldPulse(att, now, openedAt(ticket.id));
  // What the last run says now behaves differently (or a warning that it named nothing), under its last message.
  // Changes the runs left alone because the ticket didn't ask for them: "N ideas", each one tap from a Backlog ticket.
  const ideas = !!limit && openIdeas(ticket).length > 0;
  const tryIt = tryLine(ticket, ownWorking || !!huddleLine, boardColumnOf(ticket));
  // A rough version waits for the user's look (the shape check).
  const shape = shapeChip(ticket, ownWorking || !!huddleLine);
  // Waiting on the user's answer: Claude's waiting face stays in place of the dot (the end-of-run mark leaves after a moment).
  const waitFace = att ? attentionMood(att.kind) : null;
  const artifact = newestArtifact(ticket);
  const artifactHref = safeHref(artifact?.url);
  const hasJobs = !!jobs && !!jobChip(jobs, ticket.id);
  // A main ticket whose "with you" steps wait for the user's answers (in its chat): "Needs you · n".
  const stepsWaiting = ticket.main ? ticket.familyCard?.needsYou ?? [] : [];
  const fromSteps = !!att && stepsWaiting.length > 0 && (stepsWaiting.some((w) => w.label === att.label) || / (?:steps|tasks) need you$/.test(att.label));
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
  // The muted line: "7 of 16 tasks · 6% of 5h · 5m". Steps only part way; the plan's 5-hour share (the feature's on a
  // main card, helpers included) yellow from 10%, red when the ticket's last run stopped at its cap; the week's share is
  // in the hover. The run's time while it works, else how long ago it last spoke.
  const workingNames = fc ? familyWorkingNames(fc) : [];
  const used = fc ? fc.plan : ticket.planUsed;
  // A Codex ticket shows its share of Codex's own plan (from its plan reports); a feature's total stays Claude's.
  const codexPlan = !fc && ai === "codex";
  const five = planOf(used, "fiveHour", codexPlan ? "codex" : "claude");
  const week = planOf(used, "week", codexPlan ? "codex" : "claude");
  const ran = codexPlan ? five !== null : (fc ? fc.costUsd : ticket.costUsd ?? 0) > 0;
  const capped = overCap(ticket);
  const facts: { key: string; node: ReactNode }[] = [];
  if (fc && stepsShown(fc)) facts.push({ key: "steps", node: (
    <span title={workingNames.length ? `Working now:\n${workingNames.join("\n")}` : "No task is working now"}>{stepsText(fc)}</span>
  ) });
  if (five !== null && (five > 0 || ran)) facts.push({ key: "plan", node: (
    <span className={`card-plan${capped ? " over" : five >= 10 ? " hi" : ""}`}
      title={codexPlan
        ? `This ticket used about ${planPct(five)} of your Codex 5-hour window${week !== null ? ` and ${planPct(week)} of its weekly window` : ""}, from Codex's own plan reports.`
        : `${fc ? "This feature" : "This ticket"} used ${planPct(five)} of your 5-hour plan window${week !== null ? ` and ${planPct(week)} of this week` : ""}${fc ? ", its tasks and huddle helpers included" : ", huddle helpers included"}. Estimated from this ${machine()}'s Claude activity.${capped ? " Its last run stopped at its spending cap." : ""}`}>
      {planPct(five)} of 5h
    </span>
  ) });
  if (ownWorking && ticket.runStartedAt) facts.push({ key: "time", node: (
    <span className="card-run-time"><ClaudeFace mood={runMood(ticket.lastActivity)} size={20} /><span className="card-run-word">{runWord(runMood(ticket.lastActivity))}</span><Elapsed since={ticket.runStartedAt} sep={false} /></span>
  ) });
  else if (lastAt && !working) facts.push({ key: "time", node: <time dateTime={lastAt} title={fullTime(lastAt)}>{timeAgo(lastAt)}</time> });
  // A main ticket's plan runs in the background: its card shows In progress instead, unless it stopped.
  const planPill = ticket.plan && ticket.plan.state !== "done" && !(ticket.main && (ticket.plan.state === "running" || ticket.plan.state === "finishing")) && (
    <span className={`badge plan ${ticket.plan.state}`} title="This ticket's plan runs its tasks">
      Plan {ticket.plan.state === "finishing" ? "final check" : ticket.plan.state}
    </span>
  );
  // At most one pill: Sign-in needed, then the end-of-run mark, then what needs the user, then its auto huddle or a stopped plan.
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
  const pill = signInChip || (finish ? finishBadge(finish) : badge) || (ticket.autoHuddle && ownWorking && autoHuddleChip(ticket.autoHuddle)) || shareChip || planPill || null;
  // Something on this card moves (a face, spinner, pulse, the running edge, the arrival ring): watched so its motion
  // pauses while it is off screen or under the open ticket (cardMotion.ts). Generous on purpose: a card left out
  // only keeps moving where nobody sees it, as before.
  const moving = arrival.ring || !!finish || (!done && (!!waitFace || pulse || working || ownWorking || !!huddleLine
    || !!ticket.huddleBusy || familyBusy || !!ticket.autoHuddle || !!ticket.terminalOpen || fc?.line?.tone === "work"));
  const ref = useRef<HTMLElement>(null);
  useEffect(() => (moving && ref.current ? watchMotion(ref.current) : undefined), [moving]);
  const runEdge = (working || !!huddleLine) && !att && !pinned;
  return (
    <ChatBot.Provider value={ai}>
    <article ref={ref}
      className={`card ${dragging ? "dragging" : ""} ${done ? "is-done" : ""} ${queued && !working ? "is-queued" : ""} ${working || huddleLine ? "is-running" : ""} ${quiet ? "is-quiet" : ""} ${att ? `needs-you att-${att.kind}` : ""}${arrival.ring ? " just-arrived" : ""}${pinned ? " is-pinned" : ""}${pinBtn ? " has-pin" : ""}${pinBtn && phone ? " pin-phone" : ""}`}
      onClick={() => { clearArrival(ticket.id); onClick?.(); }} onMouseEnter={arrival.isNew ? () => clearArrival(ticket.id) : undefined}>
      {/* Running: a light band moving down the left edge (transform only, so it costs no repaint). */}
      {runEdge && <span className="run-edge" aria-hidden />}
      {pinBtn && <PinButton pinned={pinned} onPin={onPin} />}
      {pinned && <div className="card-pinned-label" aria-hidden><PinIcon size={12} /> Pinned</div>}
      {att && (
        <div className={`your-turn att-${att.kind}`} id={a11yId && `${a11yId}-turn`}>
          {waitFace ? <span className={`yt-face${pulse ? " pulse" : ""}`} aria-hidden><ClaudeFace mood={waitFace} size={20} /></span>
            : <span className={`yt-dot ${pulse ? "pulse" : ""}`} aria-hidden />}
          <span className="yt-label">{attentionLabel(att, fromSteps ? stepsWaiting.length : 0, familyWorks)}</span>
          <span className="yt-why" title={ticket.error ?? undefined}>{att.kind === "limit" ? (chromeWaitText(ticket) ?? limitLabel(ticket)) : att.label}</span>
        </div>
      )}
      {part && (
        <div className="card-part">
          <span className={`part-chip ${part.kind}`} title={part.kind === "sub"
            ? `A sub-feature of ${part.parent.title}: it keeps its own card, chat and tasks`
            : `A task of ${part.parent.title}, shown on the board`}>{part.text}</span>
        </div>
      )}
      <KeyHint inset className="card-keys" keys={doneHint ? "↵ open · S star · P pin · M move · D done · Space drag" : `↵ open · S star${done ? "" : " · P pin"} · M move · Space drag`} />
      <div className="card-title" title={ticket.title} id={a11yId && `${a11yId}-title`}>
        {arrival.isNew && <span className="arrived-dot" role="img" aria-label="New here" title="Claude moved this card here" />}
        {ticket.important && <ImportantStar />}{ticket.title}
      </div>
      {part?.note && <div className="card-shown-note" title={part.note}>{part.note}</div>}
      {via && <div className="card-via" title={`Found in the step “${via}”`}>via {via}</div>}
      {note && (
        <div key={note.text} className={`card-note${note.fresh ? " fresh" : ""}`} title={`${claudeName}'s note: ${note.text}`}>{note.text}</div>
      )}
      {planLine && <PlanLine line={planLine} className="card-plan" />}
      {!showActivity && fc?.line && !att ? (
        <FamilyLineView line={fc.line} fc={fc} id={a11yId && `${a11yId}-line`} />
      ) : huddleLine ? (
        <div id={a11yId && `${a11yId}-line`} className="card-family-line card-huddle-line" title={huddleLine}>
          <span className="spinner" aria-hidden />
          <span className="activity-text">{huddleLine}</span>
        </div>
      ) : showActivity ? (
        // Keyed on the text, so each new step fades in instead of swapping.
        <div key={ticket.lastActivity!} id={a11yId && `${a11yId}-line`} className="card-activity" title={step ? `${ticket.lastActivity!}\n${step.quiet ? "No new step" : "Last step"} ${step.text} ago` : ticket.lastActivity!}>
          <span className="activity-text">{ticket.lastActivity}</span>
          {step && <span className={`step-age${step.quiet ? " quiet" : ""}`}>{step.quiet ? ` · quiet for ${step.text}` : ` · ${step.text}`}</span>}
        </div>
      ) : last && !signIn && previewShown(boardColumnOf(ticket)) && (
        <div className="card-last" title={last.text}>
          <span className={`who ${last.role}`}>{lastWho(last, claudeName)}:</span>{" "}
          {plainPreview(last.from === "huddle" ? digestPreview(last.text) : last.text)}
        </div>
      )}
      {/* A schedule's ticket waiting in Ready for its AI or pinned Claude account: the server's plain reason. */}
      {aiWait && (
        <div className="card-ai-wait" title={aiWait}><ClockIcon size={12} strokeWidth={1.8} /><span>{aiWait}</span></div>
      )}
      {/* With several Claude accounts: which one this run uses ("Runs on B", "Uses your Chrome · runs on A"). */}
      {/* Claude's accounts only: another AI's run isn't on one (the server still notes the board's Claude account). */}
      {ai !== "claude" ? null : ownWorking && accountSwapText(ticket) ? <div className="card-acct swap">{accountSwapText(ticket)}</div>
        : ownWorking && cardAccountLine(ticket) && <div className="card-acct">{cardAccountLine(ticket)}</div>}
      {tryIt && (
        <div className={`card-try${tryIt.warn ? " warn" : ""}`} title={tryIt.text}>
          {tryIt.warn ? tryIt.text : <><span className="card-try-label">Try this:</span> {tryIt.text}</>}
        </div>
      )}
      {(pill || facts.length > 0 || modelWarn || ticket.scheduleId || ticket.teammate || ticket.needs?.length || ticket.devices || ticket.signInPause || ticket.followUp || shape || sameFiles || bigChange || ideas || hasJobs || ticket.terminalOpen || extras.length > 0) && (
        <div className="card-meta" id={a11yId && `${a11yId}-meta`}>
          {pill}
          {ticket.teammate && <TeammateChip name={ticket.teammate} ai={ai} />}
          {ticket.scheduleId && (
            <span className="badge sched" title="Created by a schedule" aria-label="Scheduled">
              <ClockIcon size={12} strokeWidth={1.8} />
            </span>
          )}
          <ModelWarningChip warning={modelWarn} />
          <DeviceChips ticket={ticket} />
          <SignInPauseChip ticket={ticket} />
          {/* Why Claude stopped following up is history: the ticket shows it, the card doesn't. */}
          {limit && ticket.followUp && (
            <FollowUpChip slug={limit.slug} ticket={ticket} onError={limit.onError} disabled={dragging} />
          )}
          {shape && <span className="pill warn" title="A rough version is ready: open the ticket to check its shape">Shape check</span>}
          {sameFiles && <SameFilesChip ticket={ticket} onOpenTicket={onOpenTicket} disabled={dragging} />}
          {bigChange && <BigChangeChip slug={limit?.slug} ticket={ticket} onError={limit?.onError} disabled={dragging} />}
          {ideas && <IdeasChip slug={limit?.slug} ticket={ticket} onOpenTicket={onOpenTicket} onError={limit?.onError} disabled={dragging} />}
          {hasJobs && <JobChip jobs={jobs!} ticketId={ticket.id} onOpen={dragging ? undefined : onOpenJobs} />}
          {ticket.terminalOpen && <span className="badge running" title="This ticket's chat is open in a terminal"><span className="live-dot" /> In terminal</span>}
          {folded.shown.map((x) => <Fragment key={x.key}>{x.node}</Fragment>)}
          {folded.more > 0 && <span className="badge more-chips" title={hiddenLabels.join("\n")} aria-label={`${folded.more} more: ${hiddenLabels.join(", ")}`}>+{folded.more}</span>}
          {facts.length > 0 && (
            <span className="card-facts">
              {facts.map((f, i) => <Fragment key={f.key}>{i > 0 && <span className="card-facts-sep" aria-hidden> · </span>}{f.node}</Fragment>)}
            </span>
          )}
        </div>
      )}
      <FixChecksRow slug={limit?.slug} ticket={ticket} onError={limit?.onError} disabled={dragging} />
      {(share?.offer || share?.pending) && share.path && !dragging && <FolderShareNote path={share.path} offer={share.offer} pending={!!share.pending} />}
      {limit && !dragging && limitWait(ticket) && <LimitActions slug={limit.slug} ticket={ticket} onError={limit.onError} small secondary={false} />}
      {limit && !dragging && capWait(ticket) && <CapActions slug={limit.slug} ticket={ticket} onError={limit.onError} small />}
      {limit && !dragging && stallWait(ticket) && <StallActions slug={limit.slug} ticket={ticket} onError={limit.onError} small secondary={false} />}
    </article>
    </ChatBot.Provider>
  );
});
