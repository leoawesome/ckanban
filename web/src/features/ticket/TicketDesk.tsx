import { useOwnerName } from "../../hooks/botNames";
// Routine activity lives in the title sheet. Requests stay visible above the conversation.
import { deskLocked } from "./deskLock";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { NotStarted, onReconnect, type MeetingResult, type Huddle, type Profile, type Ticket } from "../../lib/api";
import { DoorIcon } from "../../components/icons";
import { useNow } from "../../hooks/useNow";
import { usePhone } from "../../hooks/usePhone";
import { ticketProvider } from "../../hooks/useProviders";
import { useSavedAvatars } from "../avatar/AvatarFace";
import { deskMate } from "../desk/desk";
import { DeskStrip } from "../desk/DeskStrip";
import { LookIn } from "../huddle/LookIn";
import { MeetingSheet } from "../huddle/MeetingSheet";
import type { HuddleSeed } from "../team/Team";
import { seatsIn } from "../huddle/meetingPeople";
import { CarrySheet, carryOn } from "./CarrySheet";
import { RunSheet, type Settings } from "./RunSettings";
import { PlanSteps } from "../board/PlanSteps";
import type { PlanLike } from "../board/runPlan";
import { SignInSheet } from "./SignInSheet";
import { nextMotion, type Motion } from "./deskMotion";
import { deskView, stripRepeats, type DeskView } from "./deskView";
import { useDeskOptions } from "./useDeskOptions";

/** What the open chat waits for, and how to get there (Chat.tsx works it out). */
export interface ChatNeed {
  /** "2 questions for you". Not used for a meeting's answer. */
  detail: string;
  /** The button's words: "Answer", "Add keys". */
  label: string;
  /** It is on screen now: a phone needs no second button for it. */
  onScreen: boolean;
  /** The last meeting's open list: how many things it found. */
  found: number | null;
  answer: () => void;
}

export type DeskPanel = null | "switch" | "carry" | "meeting" | "look" | "signin";

export function TicketDesk({ renderDetails, closeDetails, slug, profile, ticket, huddle, result, need, hideFormPrompt, failureShown, goalLabel, onGoal, sheet, selectSheet, settings, locked, pausing, onPause, onOpenMeeting, onStarted, onAddMate, onError, onStartWork }: {
  closeDetails: () => void;
  renderDetails?: (desk: React.ReactNode) => React.ReactNode;
  slug: string; profile: Profile; ticket: Ticket;
  /** The ticket's current meeting (open or just closed). */
  huddle: Huddle | null;
  result: MeetingResult | null;
  need: ChatNeed | null;
  /** What the ticket waits for when the chat can't say (another tab is open): the button and where it leads. */
  hideFormPrompt: boolean;
  /** The chat is open and its red line says why the run failed: no strip that says it again. */
  failureShown: boolean;
  goalLabel: string | null;
  onGoal: () => void;
  sheet: DeskPanel;
  selectSheet: (panel: DeskPanel) => void;
  settings: Settings;
  locked: boolean;
  pausing: boolean;
  onPause?: () => Promise<string | undefined>;
  /** The whole meeting; "say": with the cursor in its message box; "form": its start form. */
  onOpenMeeting: (how: "read" | "say" | "form", seed?: HuddleSeed) => void;
  onStarted: () => void;
  onAddMate?: () => void;
  onError: (m: string) => void;
  /** The ticket's own Start work, for "Hand over and start work" in Planning. */
  onStartWork?: () => unknown;
}) {
  const phone = usePhone();
  const now = useNow(true);
  const saved = useSavedAvatars();
  const ai = ticketProvider(ticket, profile);
  const setSheet = (next: DeskPanel) => {
    if (next && renderDetails) closeDetails();
    selectSheet(next);
  };
  const [busy, setBusy] = useState(false);
  useEffect(() => setSheet(null), [ticket.id]);
  const d = ticket.desk;
  const rests = d?.state === "rest" || d?.state === "pick";
  // Who else could come matters while someone rests, only; nothing is asked for otherwise.
  const { options } = useDeskOptions(slug, ticket, rests);
  const round = huddle && !huddle.cancelledAt && (!d?.meeting || d.meeting.id === huddle.id) ? huddle : null;
  const open = round && round.status !== "closed" ? round : null;
  const inside = open ? seatsIn(open) : [];
  const far = open ? open.progress ?? { done: inside.filter((s) => s.done).length, total: inside.length } : null;
  const botName = useOwnerName();
  const v: DeskView = deskView(ticket, ai, {
    phone, now, options, handle: botName, need: need && need.found === null ? need : null, found: need?.found ?? null,
    meeting: far && far.total > 0 ? { ...far, waitUntil: open!.waitUntil } : null,
  });
  const likely = v.likely;
  const carry = async (who: string) => {
    if (busy) return;
    setBusy(true);
    try {
      await carryOn(slug, ticket, who, botName(who));
    } catch (e) {
      if (!(e instanceof NotStarted)) onError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const answer = () => { closeDetails(); (need?.answer ?? onGoal)(); };
  const answerLabel = need ? need.label : goalLabel;
  const look = () => setSheet("look");
  let actions = null, more = null;
  switch (v.act) {
    case "call":
      actions = <button type="button" className={`btn${phone ? " ghost" : ""}`} aria-label={phone ? "Call a meeting" : undefined} onClick={() => setSheet("meeting")}><DoorIcon size={phone ? 20 : 16} />{!phone && "Call a meeting"}</button>;
      break;
    case "look": actions = <button type="button" className="btn" onClick={look}><DoorIcon size={16} />Look in</button>; break;
    case "add": actions = onAddMate && <button type="button" className="btn" onClick={() => { closeDetails(); onAddMate(); }}>Add one</button>; break;
    case "signin": actions = <button type="button" className="btn primary" onClick={() => setSheet("signin")}>Sign in</button>; break;
    case "carry": if (deskLocked(ticket)) break;
      actions = <button type="button" className="btn" aria-label="Let someone carry on" onClick={() => setSheet("carry")}>{phone ? "Switch" : "Let someone carry on"}</button>; break;
    case "answer": {
      const b = answerLabel && <button type="button" className="btn primary" onClick={answer}>{answerLabel}</button>;
      // A phone has the question right above the message box: the button comes only once it is scrolled away.
      if (!phone) actions = b;
      else if (need && !need.onScreen) more = b;
      break;
    }
    case "pick": {
      if (deskLocked(ticket)) break;
      const else_ = <button type="button" className="btn" disabled={busy} onClick={() => setSheet("carry")}>{likely ? "Someone else" : "Pick who"}</button>;
      const go = likely && <button type="button" className="btn primary" disabled={busy} onClick={() => void carry(likely.who)}>{busy ? "Sits down…" : `Let @${botName(likely.who)} carry on`}</button>;
      if (phone) more = <>{go}{else_}</>;
      else actions = <>{else_}{go}</>;
      break;
    }
  }
  const meeting = v.act === "look" ? inside.map((s) => ({
    ...deskMate(s, { ai: s.ai, saved }),
    state: s.done ? "done" as const : s.working ? "working" as const : s.resting ? "resting" as const : "plain" as const,
  })) : [];
  const visits = (d?.visiting ?? []).map(handle => {
    const turn = ticket.guestTurns?.findLast(t => t.kind === "teammate" && (t.teammate || t.key) === handle && (t.status === "working" || t.status === "queued"));
    return { handle, turn: turn?.id, at: Date.parse(turn?.at ?? ""), mate: { ...deskMate(handle, { ai: turn?.ai, saved }), handle: botName(handle) } };
  });
  // Keyed by board and ticket in TicketDrawer. Only this open copy remembers its previous frame.
  const previous = useRef<Motion>();
  const [opened, setOpened] = useState(Date.now);
  const [expired, setExpired] = useState<string>();
  useEffect(() => onReconnect(() => {
    previous.current = undefined;
    setOpened(Date.now());
  }), []);
  const motion = nextMotion(previous.current, {
    ticket: ticket.id, who: v.who, ready: !!d, state: v.state, visitors: visits,
    review: open && !open.waitUntil && inside.length ? open.id : undefined,
    closed: round?.status === "closed" && round.closedAt && Date.parse(round.closedAt) > opened ? round.id : undefined,
    result: !!(result?.items.length || result?.summary),
    since: Date.parse((v.state === "meeting" ? open?.createdAt : d?.since ?? ticket.runStartedAt) ?? ""),
  }, opened, expired);
  useLayoutEffect(() => { previous.current = motion; });
  const note = motion.event === "note" ? motion.delivered : undefined;
  useEffect(() => {
    if (!note) return;
    // Return to the current activity once the letter has landed, even with motion disabled.
    const timer = window.setTimeout(() => setExpired(note), 2500);
    return () => window.clearTimeout(timer);
  }, [note]);
  const reviewing = open?.status === "live" && !open.waitUntil ? meeting.filter(m => m.state === "working") : [];
  const acknowledge = note && (v.state === "plain" || v.state === "done" || v.state === "meeting");
  const count = result?.items.length ?? 0;
  const conclusion = count ? `${count} ${count === 1 ? "finding" : "findings"}` : "The summary is ready";
  // The phone header already announces replies. Keep the full desk in ticket details.
  const phoneReply = phone && d?.state === "need" && ticket.attention?.kind === "reply" && !need && ticket.outcome !== "failed";
  const urgent = rests || (v.state === "needs" && !phoneReply) || v.act === "signin" || !!huddle?.forYou;
  const mate = v.who ? { ...deskMate(settings.who, { ai, saved }), handle: v.who, gone: botName.deleted?.(settings.who) !== undefined } : null;
  // Answer on a computer scrolls to a question already on screen: no reason to keep a strip that only repeats the header.
  const button = !!more || (!!actions && !(v.act === "answer" && need?.onScreen));
  const repeats = stripRepeats(v, { button, people: visits.length > 0 || meeting.length > 0 || !!huddle?.forYou });
  // The phone details sheet's teammate line already says working, idle or finished, and the ⋯ menu calls or opens a
  // meeting: the strip there only repeats it unless it has people, a warning or another action.
  const sheetRepeats = !!renderDetails && (v.state === "working" || v.state === "plain" || v.state === "done")
    && (v.act === "call" || v.act === "look" || v.act === null) && !v.warn && !visits.length && !meeting.length && !huddle?.forYou;
  const told = failureShown && !renderDetails && v.state === "needs" && !need && !visits.length && !huddle?.forYou;
  const strip = told || (hideFormPrompt && v.act === "answer") || (repeats && !renderDetails) || sheetRepeats ? null : (
    <DeskStrip seated={motion.seated}
      mate={mate} state={v.state} edge={v.edge}
      title={acknowledge ? `${v.unnamed ? "The teammate" : `@${v.who}`} has the review` : v.title}
      sub={acknowledge ? conclusion : v.sub}
      visitors={visits.map(x => x.mate)} meeting={meeting} reviewing={reviewing}
      actions={actions} more={more} warn={v.warn} />
  );
  return (
    <>
      {renderDetails ? renderDetails(strip) : urgent && strip}
      {sheet === "switch" && <RunSheet profile={profile} ticket={ticket} settings={settings}
        locked={locked} pausing={pausing} onPause={onPause} onStartWork={onStartWork} onClose={() => setSheet(null)} />}
      {sheet === "carry" && <CarrySheet slug={slug} ticket={ticket} boardAi={profile.provider} onClose={() => setSheet(null)} />}
      {sheet === "meeting" && <MeetingSheet slug={slug} ticketId={ticket.id} onStarted={onStarted} onLook={look} onMore={(seed) => onOpenMeeting("form", seed)} onClose={() => setSheet(null)} />}
      {sheet === "look" && open && <LookIn slug={slug} huddle={open} onRead={() => onOpenMeeting("read")} onSay={() => onOpenMeeting("say")} onError={onError} onClose={() => setSheet(null)} />}
      {sheet === "signin" && <SignInSheet onClose={() => setSheet(null)} />}
    </>
  );
}

export function Steps({ plan, live, ticket }: { plan: PlanLike; live: boolean; ticket: Ticket }) {
  const kept = plan.items.filter((i) => i.state !== "dropped");
  if (!kept.length) return null;
  const done = kept.filter((i) => i.state === "done").length;
  return (
    <details className="dk-steps">
      <summary>Current steps <span className="muted">{done} of {kept.length} done</span></summary>
      <PlanSteps plan={plan} live={live} tools={ticket.runTools} endedAt={live ? null : ticket.runEndedAt} />
    </details>
  );
}
