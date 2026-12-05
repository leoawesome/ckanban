import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { copy } from "../../lib/api";
import { avatarColor, avatarLetter } from "../avatar/avatar";
import { plainActivity, stepsSummary } from "./chatTurns";
import { CheckIcon, CopyIcon } from "../../components/icons";
import { AvatarFace, useAvatar, useClaudeName } from "../avatar/AvatarFace";
import { openAvatarEditor } from "../avatar/AvatarEditor";
import type { AvatarMood } from "../avatar/avatarLook";
import { elapsed, fullTime, timeAgo } from "../../lib/time";
import { toast } from "../../components/toast";
import { stillOffscreen } from "./stillOffscreen";

/**
 * The chat's message layout, shared by the ticket chat and quick chats (Claude panel, phone Ask tab): a turn is an
 * avatar and a "Claude · 3m ago" name line, then the replies, steps lines and cards under it. Rows that continue a
 * turn show no avatar or name (screen readers still hear the name).
 */

/** Claude's face (the user's saved choice or the default animal); a turn's avatar rests (idle). `live`: drawn in live 3D,
 *  not as a baked loop. */
export function ClaudeFace({ mood = "idle", size, live }: { mood?: AvatarMood; size: number; live?: boolean }) {
  return <AvatarFace look={useAvatar("claude")} mood={mood} size={size} live={live} />;
}

/**
 * Claude's avatar at the start of its turn: its face, at rest. While Claude works, a thin ring turns around the avatar
 * of the turn it is working in (useWorkingRing): the chat's one moving thing. A tap opens the avatar editor with Claude
 * picked (name and face), the same one as the Team page.
 */
export function ClaudeAvatar() {
  const label = `Change ${possessive(useClaudeName())} avatar`;
  // Its blink pauses while scrolled out of view (stillOffscreen.ts).
  const ref = useRef<HTMLButtonElement>(null);
  useEffect(() => (ref.current ? stillOffscreen(ref.current) : undefined), []);
  return (
    <button ref={ref} type="button" className="turn-av claude turn-av-btn" aria-label={label} title={label}
      onClick={(e) => { e.stopPropagation(); openAvatarEditor("claude"); }}>
      <ClaudeFace size={36} />
    </button>
  );
}

/** "Claude's", "Max'": for the avatar button's label. */
const possessive = (name: string) => (/s$/i.test(name) ? `${name}'` : `${name}'s`);

/**
 * While `on` (Claude works), the ring turns around the avatar of the chat log's last turn start, the turn the live line,
 * reply or steps belong to. Found after each render by walking back from the log's end to the first turn start (a few
 * rows), so the turns themselves don't need to know which one is live and memoized rows aren't drawn again.
 */
export function useWorkingRing(log: RefObject<HTMLElement | null>, on: boolean) {
  const ringed = useRef<Element | null>(null);
  useLayoutEffect(() => {
    let av: Element | null = null;
    if (on && log.current) {
      for (let el = log.current.lastElementChild; el; el = el.previousElementSibling) {
        if (el.classList.contains("turn") && el.classList.contains("start")) {
          av = el.querySelector(":scope > .turn-av.claude");
          break;
        }
      }
    }
    if (ringed.current && ringed.current !== av) ringed.current.classList.remove("ringing");
    av?.classList.add("ringing");
    ringed.current = av;
  });
  useEffect(() => () => ringed.current?.classList.remove("ringing"), []);
}

/** A letter avatar (another ticket, later a teammate): colour from `seed`, so it stays the same everywhere. */
export function LetterAvatar({ seed, name }: { seed: string; name: string }) {
  return <span className="turn-av" style={{ background: avatarColor(seed) }} aria-hidden>{avatarLetter(name)}</span>;
}

export function Turn({ start, avatar = <ClaudeAvatar />, name: given, sub, at, className, children }: {
  /** First row of the turn: shows the avatar and the name line. */
  start: boolean;
  avatar?: ReactNode;
  /** Missing: Claude, under the name the user gave it (useClaudeName). */
  name?: ReactNode;
  /** After the name, e.g. "from another ticket". */
  sub?: ReactNode;
  at?: string;
  className?: string;
  children: ReactNode;
}) {
  const claude = useClaudeName();
  const name = given ?? claude;
  return (
    <div className={`turn${start ? " start" : ""}${className ? ` ${className}` : ""}`}>
      {start && avatar}
      {start && (
        <div className="turn-name">
          <b>{name}</b>
          {sub && <span>{sub}</span>}
          {at && <time dateTime={at} title={fullTime(at)}>{timeAgo(at)}</time>}
        </div>
      )}
      <div className="turn-body">
        {!start && typeof name === "string" && <span className="sr-only">{name}:</span>}
        {children}
      </div>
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
export function ReplyActions({ text, simpler, newest, lastOfTurn, active }: {
  text: () => string;
  simpler?: ReactNode;
  newest?: boolean;
  lastOfTurn?: boolean;
  active?: boolean;
}) {
  return (
    <div className={`reply-actions${newest ? " newest" : ""}${lastOfTurn ? " last-of-turn" : ""}${active ? " active" : ""}`}>
      <CopyButton text={text} />
      {simpler}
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
 * The steps of one reply: one line after its text, "✓ Did 14 steps · 1 failed"; click to see each step by its real tool
 * name. While Claude works in this turn it is the chat's one live line, in plain words: live "step" names what the step
 * does ("Looking through files · step 2 · 1s"), live "wait" is between steps ("Claude is thinking… · 6 steps so far").
 */
export function StepsLine({ items, live, activity, old, children }: {
  items: { text: string; error?: true; at?: string }[];
  live: "step" | "wait" | false;
  /** The run's live line ("Running gh"); fills in when the step's own label says nothing plain. */
  activity?: string | null;
  old?: boolean;
  /** The step list (ToolRows). */
  children: ReactNode;
}) {
  useSecondTick(live === "step");
  const claude = useClaudeName();
  const s = stepsSummary(items, live, activity);
  const since = live === "step" ? items.at(-1)?.at : undefined;
  return (
    <details className={`steps-line${old ? " inherited" : ""}${live ? " live" : ""}`}>
      <summary>
        {!live && <span className="steps-icon" aria-hidden><CheckIcon size={14} className="icon steps-ok" /></span>}
        {/* Only the action is read out as it changes; the ticking time stays outside it. */}
        <span className="steps-text" role={live ? "status" : undefined}>{s.text ?? `${claude} is thinking…`}</span>
        {live && <span className="steps-meta">· {s.step}{since && <span title={`This step started ${fullTime(since)}`}> · {elapsed(since)}</span>}</span>}
        {s.failed > 0 && <span className="steps-failed">· {s.failed} failed</span>}
      </summary>
      {children}
    </details>
  );
}

/**
 * Claude's live line before the turn has steps (thinking, starting) or when the run went quiet: what it is doing in plain
 * words and for how long, as plain text (the turn's avatar ring is what moves). When it starts a new turn it shows
 * Claude's avatar and name, like any turn.
 */
export function WorkingRow({ start, activity, startedAt, stalled, children }: {
  start: boolean;
  activity: string | null;
  startedAt?: string | null;
  /** No output for this many minutes: the row turns amber (children: what the user can do). */
  stalled?: number | null;
  children?: ReactNode;
}) {
  useSecondTick(!!startedAt && !stalled);
  const since = startedAt ? elapsed(startedAt) : "";
  const claude = useClaudeName();
  return (
    <Turn start={start} at={start ? startedAt ?? undefined : undefined} className="working">
      <div className={`live-line${stalled ? " stalled" : ""}`}>
        {/* The one live line while Claude works; the ticking time stays outside it so it isn't read every second. */}
        <span role="status" className="live-action">
          {stalled ? `No output for ${stalled} min` : plainActivity(activity) ?? `${claude} is thinking…`}
        </span>
        {since && !stalled && <span className="live-meta" aria-hidden>· {since}</span>}
      </div>
      {children}
    </Turn>
  );
}

/** A run that ended with an error, on Claude's side: the first line, Retry and the full text behind Details. */
export function ErrorTurn({ error, onRetry, retryDisabled }: { error: string; onRetry?: () => void; retryDisabled?: boolean }) {
  const [open, setOpen] = useState(false);
  const first = error.trim().split("\n")[0].slice(0, 240);
  return (
    <Turn start className="error">
      <div className="error-line" role="alert">
        <span>The run stopped with an error: {first}</span>
        <span className="error-actions">
          {onRetry && <button type="button" className="act-btn" disabled={retryDisabled} onClick={onRetry}>Retry</button>}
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
  const claude = useClaudeName();
  const was = useRef(live);
  const [said, setSaid] = useState("");
  useEffect(() => {
    if (was.current && !live) setSaid(`${claude} replied`);
    else if (live) setSaid("");
    was.current = live;
  }, [live, claude]);
  return <span className="sr-only" role="status">{said}</span>;
}

/** Clicks on Stop this soon after it took Send's place are a double tap on Send, not a stop. */
const STOP_GUARD_MS = 800;

/**
 * The composer's main button: Send, or Stop while Claude works and there is nothing to send. With a draft typed during
 * a run, a small Stop sits next to Send.
 */
export function SendOrStop({ running, hasDraft, stopping, onStop, send }: {
  running: boolean;
  hasDraft: boolean;
  stopping: boolean;
  onStop: () => void;
  /** The Send button. */
  send: ReactNode;
}) {
  const alone = running && !hasDraft;
  // Stop appears in Send's place (alone) or beside it (a draft typed during the run): either way a tap meant for Send
  // can land on it, so both ignore taps for STOP_GUARD_MS after they appear or move.
  const place = !running ? "" : alone ? "alone" : "beside";
  const shownAt = useRef(0);
  useEffect(() => {
    if (place) shownAt.current = Date.now();
  }, [place]);
  const guardedStop = () => Date.now() - shownAt.current >= STOP_GUARD_MS && onStop();
  const label = stopping ? "Stopping…" : "Stop";
  if (alone) {
    return (
      <button className="btn danger small stop-btn" disabled={stopping}
        onClick={guardedStop}>
        <span aria-hidden>■</span> {label}
      </button>
    );
  }
  return (
    <>
      {running && (
        <button className="btn danger small stop-btn icon-only" disabled={stopping} onClick={guardedStop} aria-label={label} title={label}>
          <span aria-hidden>■</span>
        </button>
      )}
      {send}
    </>
  );
}
