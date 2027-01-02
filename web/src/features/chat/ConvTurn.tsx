import { useDeleted } from "../../hooks/botNames";
import { DeletedMark } from "../../components/DeletedMark";
import { useLookOnly } from "../../lib/lookOnly";
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from "react";
import { copy } from "../../lib/api";
import { avatarColor, avatarLetter } from "../avatar/avatar";
import { plainActivity, stepsSummary } from "./chatTurns";
import { ArrowUpIcon, CheckIcon, ChevronRightIcon, CopyIcon, StopSquareIcon } from "../../components/icons";
import { watchFaceMotion } from "../avatar/faceMotion";
import { AvatarFace, useAvatar } from "../avatar/AvatarFace";
import { openAvatarEditor } from "../avatar/AvatarEditor";
import type { AvatarMood } from "../avatar/avatarLook";
import { elapsed, fullTime, timeAgo } from "../../lib/time";
import { toast } from "../../components/toast";
import { stillOffscreen } from "./stillOffscreen";

/**
 * The chat's message layout, shared by the ticket chat and quick chats (Claude panel, phone Ask tab), in the familiar
 * chat app look: a turn is a "Claude · 3m ago" name line, then the reply bubbles, steps lines and cards under it, with
 * Claude's face at the bottom of the group. Every row draws the face and the CSS shows only the group's last one (a row
 * continued by the next row hides it), so memoized rows aren't drawn again when a new row arrives. Rows that continue
 * a turn show no name (screen readers still hear it).
 */

/** The stable identity and display name of the current speaker. */
export const ChatTeammate = createContext<{ handle: string; name: string } | null>(null);

function useSpeaker(): { who: string; name: string } {
  const mate = useContext(ChatTeammate);
  return mate ? { who: mate.handle, name: mate.name } : { who: "", name: "Reply" };
}

/** The speaker’s face is absent when historical authorship is unknown. */
export function ClaudeFace({ mood = "idle", size, live }: { mood?: AvatarMood; size: number; live?: boolean }) {
  const { who } = useSpeaker();
  const look = useAvatar(who), gone = useDeleted(who);
  return who ? <AvatarFace look={look} mood={mood} size={size} live={live} className={gone ? "gone" : undefined} /> : null;
}

/**
 * Claude's avatar at the start of its turn: its face, at rest. While Claude works, a thin ring turns around the avatar
 * of the turn it is working in (useWorkingRing): the chat's one moving thing. A tap opens the avatar editor with Claude
 * picked (name and face), the same one as the Team page.
 */
export function ClaudeAvatar() {
  const { who, name } = useSpeaker();
  const look = useLookOnly(), gone = useDeleted(who);
  const label = `Change ${possessive(name)} avatar`;
  // Its blink pauses while scrolled out of view (stillOffscreen.ts).
  const ref = useRef<HTMLButtonElement>(null);
  useEffect(() => (ref.current ? stillOffscreen(ref.current) : undefined), []);
  if (!who) return null;
  if (look || gone) return <span className="turn-av claude"><ClaudeFace size={36} /></span>;
  return (
    <button ref={ref} type="button" className="turn-av claude turn-av-btn" aria-label={label} title={label}
      onClick={(e) => { e.stopPropagation(); openAvatarEditor(who); }}>
      <ClaudeFace size={36} />
    </button>
  );
}

/** "Claude's", "Max'": for the avatar button's label. */
const possessive = (name: string) => (/s$/i.test(name) ? `${name}'` : `${name}'s`);

/**
 * While `on` (Claude works), the ring turns around the face of the chat log's last Claude row: the typing bubble, the
 * reply being written or the newest steps, where the group's face shows. Found after each render by walking back from
 * the log's end to that row (a few rows: only the user's queued messages and notes can follow it), so the rows
 * themselves don't need to know which one is live and memoized rows aren't drawn again.
 */
export function useWorkingRing(log: RefObject<HTMLElement | null>, on: boolean) {
  const ringed = useRef<Element | null>(null);
  const unwatch = useRef<() => void>(undefined);
  useLayoutEffect(() => {
    let av: Element | null = null;
    if (on && log.current) {
      for (let el = log.current.lastElementChild; el && !av; el = el.previousElementSibling) {
        if (el.classList.contains("turn")) av = el.querySelector(":scope > .turn-av.claude");
      }
    }
    if (av === ringed.current) return;
    unwatch.current?.();
    ringed.current?.classList.remove("ringing");
    av?.classList.add("ringing");
    ringed.current = av;
    unwatch.current = av ? watchFaceMotion(av, "spin") : undefined;
  });
  useLayoutEffect(() => () => {
    unwatch.current?.();
    ringed.current?.classList.remove("ringing");
    ringed.current = null;
  }, []);
}

/** A letter avatar (another ticket, later a teammate): colour from `seed`, so it stays the same everywhere. */
export function LetterAvatar({ seed, name }: { seed: string; name: string }) {
  return <span className="turn-av" style={{ background: avatarColor(seed) }} aria-hidden>{avatarLetter(name)}</span>;
}

export function Turn({ start, avatar = <ClaudeAvatar />, name: given, sub, at, className, style, entry, children, footer }: {
  /** First row of the turn: shows the name line. */
  start: boolean;
  /** Drawn on every row; only the group's last row shows it (styles.css). null: none, for a row that isn't a message
   *  (quick replies): give it the class "no-av" so the row above keeps its face. */
  avatar?: ReactNode;
  /** Missing: Claude, under the name the user gave it (useClaudeName). */
  name?: ReactNode;
  /** After the name, e.g. "from another ticket". */
  sub?: ReactNode;
  at?: string;
  className?: string;
  /** E.g. a sender's colour (`--peer`) for its tinted bubble and name. */
  style?: CSSProperties;
  /** The message's uuid, for a jump to it (⌘K's chat search). */
  entry?: string;
  /** A separate grid row below the face and bubble, even when the controls wrap. */
  footer?: ReactNode;
  children: ReactNode;
}) {
  const { who, name: claude } = useSpeaker();
  const name = given ?? claude, gone = useDeleted(who);
  return (
    <div className={`turn${start ? " start" : ""}${className ? ` ${className}` : ""}`} style={style} data-entry={entry}>
      {avatar}
      {start && (
        <div className="turn-name">
          <b>{name}</b>
          {given === undefined && <DeletedMark who={who} />}
          {sub && <span>{sub}</span>}
          {at && <time dateTime={at} title={fullTime(at)}>{timeAgo(at)}</time>}
        </div>
      )}
      <div className="turn-body">
        {!start && typeof name === "string" && <span className="sr-only">{name}{given === undefined && gone ? ", deleted" : ""}:</span>}
        {children}
      </div>
      {footer}
    </div>
  );
}

/** Copies the reply as shown (or a message: label, onCopied); ✓ for a moment after. icon false: words only, "✓ Copied". */
export function CopyButton({ text, label = "Copy this reply", icon = true, onCopied }: {
  text: () => string;
  label?: string;
  icon?: boolean;
  onCopied?: () => void;
}) {
  const [done, setDone] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => () => clearTimeout(timer.current), []);
  return (
    <button type="button" className={`act-btn${done ? " copied" : ""}`} aria-label={done ? "Copied" : label}
      onClick={async () => {
        if (!(await copy(text()))) return void toast("Couldn't copy: select the text and copy it instead", { tone: "error" });
        setDone(true);
        onCopied?.();
        clearTimeout(timer.current);
        timer.current = setTimeout(() => setDone(false), 1500);
      }}>
      {icon ? <>{done ? <CheckIcon size={14} /> : <CopyIcon size={14} />} {done ? "Copied" : "Copy"}</> : done ? "✓ Copied" : "Copy"}
    </button>
  );
}

/**
 * "Copy · Say it simpler" under a reply. On a computer it shows on hover or focus (always on the newest reply); on a
 * phone, under the last reply of each turn. active: something is going on in it (simplifying, simpler version shown).
 */
export function ReplyActions({ text, simpler, extra, newest, lastOfTurn, active }: {
  text: () => string;
  simpler?: ReactNode;
  /** One more action after them (a side chat's "Add to ticket chat"). */
  extra?: ReactNode;
  newest?: boolean;
  lastOfTurn?: boolean;
  active?: boolean;
}) {
  return (
    <div className={`reply-actions${newest ? " newest" : ""}${lastOfTurn ? " last-of-turn" : ""}${active ? " active" : ""}`}>
      <CopyButton text={text} />
      {simpler}
      {extra}
    </div>
  );
}

/** Re-renders every second while `on` (live timers). */
function useSecondTick(on: boolean) {
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!on) return;
    const timer = setInterval(() => setTick((t) => t + 1), 1000);
    return () => clearInterval(timer);
  }, [on]);
}

/**
 * The steps of one reply: one pill after its text, "✓ Did 14 steps · 1 failed"; click to see each step by its real tool
 * name. While Claude works in this turn it is the typing bubble, the chat's one live line, in plain words: live "step"
 * names what the step does ("Looking through files · step 2 · 1s"), live "wait" is between steps ("Thinking · 6 steps
 * so far"). One line with a chevron at its end while closed; a tap opens the step list inside the same bubble, and the
 * action then shows in full. When the run ends the bubble turns into the pill in the same place.
 */
export function StepsLine({ items, before = 0, messages, live, activity, old, children }: {
  items: { text: string; error?: true; at?: string }[];
  /** Steps done before these, which are not in the list (a teammate's own chat keeps the newest ones). */
  before?: number;
  /** Short messages among the steps, folded with them (a teammate's own chat). */
  messages?: number;
  live: "step" | "wait" | false;
  /** The run's live line ("Running gh"); fills in when the step's own label says nothing plain. */
  activity?: string | null;
  old?: boolean;
  /** The step list (ToolRows). */
  children: ReactNode;
}) {
  const s = stepsSummary(items, live, activity, before, messages);
  const since = live === "step" ? items.at(-1)?.at : undefined;
  return (
    <details className={`steps-line${old ? " inherited" : ""}${live ? " live" : ""}`}>
      {live ? (
        // The typing bubble; a tap opens the step list.
        <summary data-live-line="">
          <LiveLine action={s.text ?? LIVE_THINKING} meta={s.step} since={since} />
          {s.failed > 0 && <span className="steps-failed">· {s.failed} failed</span>}
          <ChevronRightIcon size={14} className="icon live-chev" />
        </summary>
      ) : (
        <summary>
          <span className="steps-icon" aria-hidden><CheckIcon size={14} className="icon steps-ok" /></span>
          <span className="steps-text">{s.text}</span>
          {s.failed > 0 && <span className="steps-failed">· {s.failed} failed</span>}
        </summary>
      )}
      {before > 0 && <div className="muted small">{before} earlier {before === 1 ? "step isn't" : "steps aren't"} listed.</div>}
      {children}
    </details>
  );
}

/** The live line while Claude thinks (no step yet, or between steps). The fox and the name line already say who it is,
 *  so no "Claude is…". Display text only: the server's marker stays THINKING_LINE (avatarMood.ts). */
export const LIVE_THINKING = "Thinking";

/**
 * What Claude is doing now, as one line: three soft dots, the action ("Using the browser") and, muted, the step and how
 * long it has taken ("· step 18 · 5s"). The typing bubble draws it (StepsLine live, WorkingRow, in an element with
 * `data-live-line`), and a docked row can draw the same line: `fox` puts Claude's face with its turning ring in front.
 * Only the action is read out as it changes; the ticking time stays outside it. stalled: no dots, no time. quiet: no
 * live region (the docked copy, so a screen reader doesn't read each step twice; the bubble's line still speaks).
 */
export function LiveLine({ action, meta, since, stalled, fox, quiet }: {
  action: string;
  /** "step 18", "6 steps so far". */
  meta?: string;
  /** ISO time the step (or the run) started: the ticking "5s". */
  since?: string | null;
  stalled?: boolean;
  fox?: boolean;
  quiet?: boolean;
}) {
  const ring = useRef<HTMLSpanElement>(null);
  const dots = useRef<HTMLSpanElement>(null);
  useEffect(() => ring.current ? watchFaceMotion(ring.current, "spin") : undefined, [fox]);
  useEffect(() => {
    const stops = Array.from(dots.current?.children ?? [], dot => watchFaceMotion(dot, "typing-bob"));
    return () => stops.forEach(stop => stop());
  }, [stalled]);
  const ticking = !!since && !stalled;
  useSecondTick(ticking);
  const time = ticking ? elapsed(since!) : "";
  return (
    <>
      {fox && <span ref={ring} className="turn-av claude live-fox ringing" aria-hidden><ClaudeFace size={24} /></span>}
      {!stalled && <span ref={dots} className="typing-dots" aria-hidden><i /><i /><i /></span>}
      <span role={quiet ? undefined : "status"} className="live-action">{action}</span>
      {(meta || time) && (
        <span className="live-meta" title={ticking ? `Started ${fullTime(since!)}` : undefined}>
          · {meta}{meta && time ? " · " : ""}{time}
        </span>
      )}
    </>
  );
}

/**
 * Claude's live line before the turn has steps (thinking, starting) or when the run went quiet: the typing bubble with
 * what it is doing in plain words and for how long (the face's ring and the dots move). When it starts a new turn it
 * shows Claude's name, like any turn.
 */
export function WorkingRow({ start, activity, startedAt, stalled, children }: {
  start: boolean;
  activity: string | null;
  startedAt?: string | null;
  /** No output for this many minutes: the row turns amber (children: what the user can do). */
  stalled?: number | null;
  children?: ReactNode;
}) {
  return (
    <Turn start={start} at={start ? startedAt ?? undefined : undefined} className="working">
      {/* The typing bubble: the one live line while Claude works. */}
      <div className={`live-line typing${stalled ? " stalled" : ""}`}>
        <div data-live-line="">
          <LiveLine action={stalled ? `No output for ${stalled} min` : plainActivity(activity) ?? LIVE_THINKING}
            since={startedAt} stalled={!!stalled} />
        </div>
      </div>
      {children}
    </Turn>
  );
}

/**
 * A run that ended with an error, on Claude's side: the first line, Retry and the full text behind Details.
 * why: a ticket's failed run, only the reason in plain words, with "Try again" as a real button (without onRetry the
 * phone's bar above the message box has it).
 */
export function ErrorTurn({ error, why, onRetry, retryDisabled }: { error: string; why?: string; onRetry?: () => void; retryDisabled?: boolean }) {
  const [open, setOpen] = useState(false);
  const first = error.trim().split("\n")[0].slice(0, 240);
  return (
    <Turn start className="error">
      <div className="error-line" role="alert">
        <span className="error-why">{why || `The run stopped with an error: ${first}`}</span>
        <span className={`error-actions${why ? " below" : ""}`}>
          {onRetry && <button type="button" className={why ? "btn primary" : "act-btn"} disabled={retryDisabled} onClick={onRetry}>{why ? "Try again" : "Retry"}</button>}
          <button type="button" className="act-btn" aria-expanded={open} onClick={() => setOpen((v) => !v)}>{open ? "Hide details" : "Details"}</button>
        </span>
      </div>
      {open && <pre className="error-details">{error}</pre>}
    </Turn>
  );
}

export function TimeDivider({ label }: { label: string }) {
  return <div className="time-divider" role="separator"><span>{label}</span></div>;
}

/**
 * One hidden status line for screen readers: "Claude replied" once a streamed reply ends. The streaming text itself is
 * aria-busy (not live), so it isn't read again on every chunk.
 */
export function ReplyAnnouncer({ live }: { live: boolean }) {
  const { name: claude } = useSpeaker();
  const was = useRef(live);
  const [said, setSaid] = useState("");
  useEffect(() => {
    if (was.current && !live) setSaid(`${claude} replied`);
    else if (live) setSaid("");
    was.current = live;
  }, [live, claude]);
  return <span className="sr-only" role="status">{said}</span>;
}

/** A double tap on Send can land on the microphone or Stop as soon as the draft clears. */
const STOP_GUARD_MS = 800;

export function SendOrStop({ running, hasDraft, stopping, onStop, onSend, sendOff, sending, uploading, microphone, label: says, busy, keyHint }: {
  microphone?: (guarded: () => boolean) => ReactNode;
  sending?: boolean;
  running: boolean;
  hasDraft: boolean;
  stopping: boolean;
  onStop: () => void;
  onSend: () => void;
  /** Send can't go now (sending, stopping): greyed. */
  sendOff?: boolean;
  uploading?: boolean;
  /** Another name than "Send" (Ask aside); `busy`: it is on its way. */
  label?: string;
  busy?: boolean;
  /** Desktop: the ↵ key hint on Send. */
  keyHint?: ReactNode;
}) {
  const { name: claude } = useSpeaker();
  const empty = !hasDraft && !uploading && !sending;
  const stop = running && empty;
  const speak = empty && microphone;
  const send = !stop && !speak;
  const wasSend = useRef(send);
  const ignoreUntil = useRef(0);
  useLayoutEffect(() => {
    if (wasSend.current && !send) ignoreUntil.current = Date.now() + STOP_GUARD_MS;
    wasSend.current = send;
  }, [send]);
  const guarded = () => Date.now() < ignoreUntil.current;
  const stopLabel = stopping ? "Stopping…" : `Stop ${claude}`;
  const label = uploading ? "Uploading…" : says ?? (sending ? "Sending…" : "Send");
  // Keep the primary button in one React slot so changing its action preserves keyboard focus.
  return <>
    {speak ? speak(guarded) : send && (
      <button type="button" className={`go-btn send${hasDraft ? " ready" : ""}`} disabled={!hasDraft || !!sendOff || !!uploading}
        aria-label={label} title={label} onClick={onSend}>
        {uploading || busy || sending ? <span className="spinner" aria-hidden /> : <ArrowUpIcon size={20} />}
        {keyHint}
      </button>
    )}
    {stop && (
      <button type="button" className="go-btn stop" disabled={stopping} aria-label={stopLabel} title={stopLabel}
        onClick={() => !guarded() && onStop()}>
        {stopping ? <span className="spinner" aria-hidden /> : <StopSquareIcon size={16} />}
      </button>
    )}
  </>;
}
