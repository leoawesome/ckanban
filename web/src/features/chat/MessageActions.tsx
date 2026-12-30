import { useEffect, useId, useRef, useState, type MouseEvent, type ReactNode } from "react";
import type { RewindResult, RewindUndoState, UndoRewindResult } from "../../lib/api";
import { CopyButton } from "./ConvTurn";
import { copyText, forkPoints, forkTitle, rewoundLine, undoneLine } from "./messageText";
import { RewindConfirm, useWholeInView, type RewindPreview } from "../ticket/Rewind";
import { putBackLabel, putBackText, type Stays } from "../ticket/rewindText";
import { useShownMessage } from "./shownMessage";
import { sentTime } from "../../lib/time";
import { usePhone } from "../../hooks/usePhone";
import { CheckIcon, MoreIcon } from "../../components/icons";

/** Rewind on a message: what the confirmation asks first and what going back does. */
export interface RewindSpec {
  /** Messages after this one that would be removed. */
  later: number;
  /** A task: its work goes into its main ticket's copy. */
  task?: boolean;
  preview: () => Promise<RewindPreview>;
  apply: (files: boolean) => Promise<RewindResult>;
  onDone: (r: RewindResult) => void;
}

/** Fork from here: the chat's title (for "<title> (fork)") and the call that makes and opens the fork. */
export interface ForkSpec {
  title: string;
  /** A quick chat: the fork is a new chat, not a new ticket. */
  chat?: boolean;
  /** Makes the fork, fills its box and opens it; resolves to what is announced. */
  run: () => Promise<string>;
}

/**
 * One of the user's messages: the bubble, then a row under it with the sent time, Copy, Fork from here and Rewind
 * (on a computer the buttons show on hover or focus; on a phone the row shows after a tap on the message, one message at
 * a time). Fork and Rewind open their confirmation under the row. sending: not in the chat yet, the row says "sending" and has no buttons.
 * seen: Claude has taken the message: "✓ Seen by Claude" first in the row under the bubble (always shown, also on a
 * phone, where it shares the line with the ⋯).
 */
export function UserMessage({ at, text, sending, seen, className, bubbleClass, off, fork, rewind, unavailable, onError, entry, copyIcon, children }: {
  at?: string;
  /** What Copy copies (pasted images become "[image]"). */
  text: string;
  sending?: boolean;
  /** Claude's name: shows "Seen by <name>". */
  seen?: string;
  className?: string;
  bubbleClass?: string;
  /** The message's uuid, for a jump to it (⌘K's chat search). */
  entry?: string;
  /** Copy is its icon alone. */
  copyIcon?: boolean;
  /** Why Fork and Rewind are off now (a run is going), or null. */
  off: string | null;
  fork?: ForkSpec;
  rewind?: RewindSpec;
  /** The ticket's AI can't rewind or fork (aiGaps.ts): Fork and Rewind show greyed, with this reason under them. */
  unavailable?: string;
  onError: (m: string) => void;
  children: ReactNode;
}) {
  const [panel, setPanel] = useState<"fork" | "rewind" | null>(null);
  const [said, setSaid] = useState("");
  const sayTimer = useRef<ReturnType<typeof setTimeout>>();
  const forkBtn = useRef<HTMLButtonElement>(null);
  const rewindBtn = useRef<HTMLButtonElement>(null);
  useEffect(() => () => clearTimeout(sayTimer.current), []);
  useEffect(() => {
    if (off) setPanel(null);
  }, [off]);
  const say = (m: string) => {
    setSaid(m);
    clearTimeout(sayTimer.current);
    sayTimer.current = setTimeout(() => setSaid(""), 4000);
  };
  const close = () => {
    const back = panel === "fork" ? forkBtn.current : rewindBtn.current;
    setPanel(null);
    back?.focus();
  };
  const time = at ? sentTime(at) : null;
  const phone = usePhone();
  const [shown, toggle] = useShownMessage(useId());
  const gapId = useId();
  // Phones: a tap on the bubble shows or hides the row. Not a tap on a link, image or button in it, nor the end of a
  // text selection.
  const tap = (e: MouseEvent) => {
    if ((e.target as HTMLElement).closest("a, button, img, summary, input")) return;
    if (window.getSelection()?.isCollapsed === false) return;
    toggle();
  };
  return (
    <div className={`me-wrap user-msg${panel ? " open" : ""}${shown ? " shown" : ""}${className ? ` ${className}` : ""}`} data-entry={entry}>
      <div className={`conv-msg user${bubbleClass ? ` ${bubbleClass}` : ""}`} onClick={phone && !sending ? tap : undefined}>{children}</div>
      <div className={`me-actions${sending ? " sending" : ""}`}>
        {sending ? <span className="msg-time">Sending…</span> : (
          <>
            {/* "✓ Seen by Claude" heads the row, so on a phone it shares one line with the ⋯ (always shown). */}
            {seen && <span className="me-meta me-receipt"><CheckIcon size={14} aria-hidden /> Seen by {seen}</span>}
            {time?.text && <time className="msg-time" dateTime={at} title={time.title}>{time.text}</time>}
            <CopyButton text={() => copyText(text)} label="Copy this message" icon={copyIcon ? "only" : false} onCopied={() => say("Copied")} />
            {fork && (
              <button ref={forkBtn} type="button" className="act-btn" disabled={!!off} aria-expanded={panel === "fork"} aria-label="Fork from here"
                title={off ?? (fork.chat ? "Start a new chat from just before this message" : "Start a new ticket from just before this message")}
                onClick={() => setPanel((p) => (p === "fork" ? null : "fork"))}>
                Fork<span className="msg-long"> from here</span>
              </button>
            )}
            {rewind && (
              <button ref={rewindBtn} type="button" className="act-btn" disabled={!!off} aria-expanded={panel === "rewind"} aria-label="Rewind to before this message"
                title={off ?? "Go back to before this message"} onClick={() => setPanel((p) => (p === "rewind" ? null : "rewind"))}>
                ⟲ Rewind
              </button>
            )}
            {/* Another AI without rewind: the same two buttons, greyed (aria-disabled keeps them focusable, so the reason is
                read out), and the reason as a line under them; a computer shows it with the buttons, on hover or focus. */}
            {unavailable && !fork && !rewind && (
              <>
                <button type="button" className="act-btn act-gap" aria-disabled="true" aria-label="Fork from here" aria-describedby={gapId}
                  title={unavailable} onClick={(ev) => ev.preventDefault()}>Fork<span className="msg-long"> from here</span></button>
                <button type="button" className="act-btn act-gap" aria-disabled="true" aria-label="Rewind to before this message" aria-describedby={gapId}
                  title={unavailable} onClick={(ev) => ev.preventDefault()}>⟲ Rewind</button>
                <span id={gapId} className="me-off me-gap">{unavailable}</span>
              </>
            )}
            {/* Phones: titles never show, so say why Fork and Rewind are off. */}
            {phone && off && (fork || rewind) && <span className="me-off">{off}</span>}
            {/* Phones: the cue that a tap shows Copy, Fork and Rewind (the bubble itself also toggles them). */}
            {phone && (
              <button type="button" className="act-btn me-more" aria-expanded={shown || !!panel} aria-label={shown ? "Hide message actions" : "Message actions"}
                onClick={toggle}><MoreIcon size={16} aria-hidden /></button>
            )}
          </>
        )}
        <span className="sr-only" role="status">{said}</span>
      </div>
      {panel === "fork" && fork && <ForkConfirm fork={fork} onClose={close} onError={onError} onDone={say} />}
      {panel === "rewind" && rewind && (
        <RewindConfirm later={rewind.later} task={rewind.task} preview={rewind.preview} onClose={close}
          onError={(m) => {
            setPanel(null);
            onError(m);
          }}
          apply={async (files) => {
            const r = await rewind.apply(files);
            setPanel(null);
            rewind.onDone(r);
          }} />
      )}
    </div>
  );
}

/** "Start "<title> (fork)" from here?" with what forking keeps and what it doesn't. */
function ForkConfirm({ fork, onClose, onError, onDone }: { fork: ForkSpec; onClose: () => void; onError: (m: string) => void; onDone: (m: string) => void }) {
  const [busy, setBusy] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  useWholeInView(panel, true);
  const go = async () => {
    setBusy(true);
    try {
      onDone(await fork.run());
      onClose();
    } catch (e: any) {
      onError(e.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div ref={panel} className="rewind-confirm fork-confirm" role="group" aria-label="Fork from here" onKeyDown={(e) => e.key === "Escape" && !busy && (e.stopPropagation(), onClose())}>
      <b>Start "{forkTitle(fork.title)}" from here?</b>
      <ul>{forkPoints(!!fork.chat).map((p) => <li key={p}>{p}</li>)}</ul>
      <div className="rewind-actions">
        <button type="button" className="btn small primary" disabled={busy} onClick={go}>{busy ? "Forking…" : "Fork"}</button>
        <button type="button" className="btn small" disabled={busy} onClick={onClose}>Cancel</button>
      </div>
    </div>
  );
}

/** The last rewind, while it can be undone: what it took back, and what the box held before it filled it. */
export interface UndoInfo {
  messages: number;
  files: number;
  /** The newer copies it left in the project folder and in Outputs. */
  stays?: Stays;
  /** The box's text after the rewind filled it, and before (null: not known, e.g. after a reload). */
  draft: { filled: string; before: string } | null;
}

export const undoFromRewind = (r: RewindResult, filled: string, before: string): UndoInfo =>
  ({ messages: r.messages, files: r.files, stays: r.stays, draft: { filled, before } });

/** After a reload: the last rewind can still be undone (the chat is as it left it), so the bar shows again. */
export const undoFromState = (s: RewindUndoState): UndoInfo | null =>
  (s.available && !s.blocked ? { messages: s.messages, files: s.files, stays: s.stays, draft: null } : null);

/**
 * "Rewound: N messages and M files went back." with Undo rewind, under the chat. Stays until the next message, a run or
 * another rewind (the chat clears `info`). Undo may ask to bring back the chat only, when files changed since. Newer
 * copies that stayed elsewhere are named, with one button that asks the teammate to put them back too.
 */
export function UndoBar({ info, off, task, undo, putBack, sendOff, onUndone, onError }: {
  info: UndoInfo;
  off: string | null;
  task?: boolean;
  /** Sends the teammate this message; the bar stays when that fails (the chat says why). */
  putBack?: (text: string) => Promise<void>;
  /** Why nothing can be sent just now, or null. */
  sendOff?: string | null;
  /** files false: the chat only. */
  undo: (files: boolean) => Promise<UndoRewindResult>;
  /** Undo worked: say `line`, reload the chat. */
  onUndone: (r: UndoRewindResult, line: string) => void;
  onError: (m: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [sending, setSending] = useState(false);
  const label = putBack ? putBackLabel(info.stays) : null;
  const sendBack = async () => {
    setSending(true);
    try {
      await putBack!(putBackText(info.stays!, task));
    } finally {
      setSending(false);
    }
  };
  // The server refused the files ("… Undo the chat only?"): its words, and the chat-only button.
  const [chatOnly, setChatOnly] = useState<string | null>(null);
  const go = async (files: boolean) => {
    setBusy(true);
    try {
      const r = await undo(files);
      onUndone(r, undoneLine(r, info.files));
    } catch (e: any) {
      const m: string = e.message ?? String(e);
      if (files && /chat only\?$/.test(m)) setChatOnly(m);
      else onError(m);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="undo-bar" role="group" aria-label="Undo rewind">
      <span role="status">{chatOnly ?? rewoundLine(info.messages, info.files, info.stays, task)}</span>
      <span className="undo-actions">
        {chatOnly ? (
          <>
            <button type="button" className="btn small" disabled={busy || !!off} title={off ?? undefined} onClick={() => go(false)}>{busy ? "Undoing…" : "Undo the chat only"}</button>
            <button type="button" className="btn small ghost" disabled={busy} onClick={() => setChatOnly(null)}>Cancel</button>
          </>
        ) : (
          <>
          {label && <button type="button" className="btn small" disabled={busy || sending || !!(off ?? sendOff)} title={off ?? sendOff ?? "Asks your teammate in the chat"} onClick={() => void sendBack()}>
            {sending ? "Sending…" : label}
          </button>}
          <button type="button" className="btn small" disabled={busy || sending || !!off} title={off ?? "Put back the chat and files as they were just before the rewind"} onClick={() => go(true)}>
            {busy ? "Undoing…" : "Undo rewind"}
          </button>
          </>
        )}
      </span>
    </div>
  );
}

/** What the last Undo did, in the bar's place until the next message or run. */
export function UndoneNote({ line, onClose }: { line: string; onClose: () => void }) {
  return (
    <div className="undo-bar done" role="status">
      <span>{line}</span>
      <button type="button" className="btn small ghost" aria-label="Hide this note" onClick={onClose}>OK</button>
    </div>
  );
}
