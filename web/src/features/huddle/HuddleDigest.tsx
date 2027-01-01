import { useState, type ReactNode } from "react";
import { digestSenders, parseDigest, type WaitingBox } from "./huddleText";
import { Markdown } from "../chat/Transcript";
import { ChevronRightIcon, HuddleIcon, PinIcon } from "../../components/icons";
import type { SessionEntry } from "../../lib/api";
import { fullTime, timeAgo } from "../../lib/time";

/**
 * Huddle messages the board delivered to this ticket's session, shown as a collapsible huddle entry (not a user
 * bubble): "Huddle · N messages · from @x, @y", the [#n] entries inside, a link to the Huddle tab. One box holds all of
 * a huddle's messages that came one after another (`texts`, in order), each with its own note and brief.
 */
export function HuddleDigest({ texts, meta, old, pending, onOpen, children }: {
  texts: string[];
  /** Beside the header where it fits, else on a second line: time, or the waiting state. */
  meta?: ReactNode;
  old?: boolean;
  pending?: boolean;
  onOpen?: () => void;
  /** Shown under the block, outside the fold (Send / Discard for an unsent one). */
  children?: ReactNode;
}) {
  const parts = texts.map((text) => ({ text, ...parseDigest(text) }));
  const senders = digestSenders(parts.flatMap((p) => p.entries));
  // Text that isn't a digest shows as it is: one message.
  const n = parts.reduce((sum, p) => sum + (p.entries.length || 1), 0);
  const block = (
    <details className={`conv-msg peer in huddle-digest${old ? " inherited" : ""}${pending ? " pending" : ""}`}>
      <summary className="conv-head">
        <ChevronRightIcon size={12} className="icon hdg-arrow" />
        <span className="hdg-main">
          <span className="hdg-top">
            <b className="icon-label"><HuddleIcon size={14} /> Huddle</b>
            <span className="muted small">· {n} message{n === 1 ? "" : "s"}</span>
            {senders.length > 0 && <span className="muted small hdg-from">· from {senders.map((s) => `@${s}`).join(", ")}</span>}
          </span>
          {meta}
        </span>
      </summary>
      {parts.map(({ text, entries, note, brief }, i) => (
        <div key={i} className="hdg-part">
          {brief && <div className="muted small hdg-brief" title={brief}><PinIcon size={12} /> Brief: {brief.split("\n")[0]}</div>}
          {note && entries.length > 0 && <div className="muted small">{note}</div>}
          {entries.length === 0 ? <Markdown text={text} /> : (
            <ol className="hdg-list">
              {entries.map((e) => (
                <li key={e.seq} className={e.from ? "" : "system"}>
                  <span className="hdg-who">[#{e.seq}] {e.from ? `@${e.from}` : "(system)"}{e.finding ? " (finding)" : ""}</span>
                  <Markdown text={e.text} />
                </li>
              ))}
            </ol>
          )}
        </div>
      ))}
      {onOpen && <button type="button" className="link-btn small" onClick={onOpen}>Open the Huddle tab →</button>}
    </details>
  );
  return children ? <div className="hdg-wrap">{block}{children}</div> : block;
}

/** Huddle messages the ticket's AI has read, with the time of the newest one. */
export function ReadHuddle({ entries, old, onOpen }: { entries: SessionEntry[]; old?: boolean; onOpen?: () => void }) {
  const at = entries.at(-1)!.at;
  return (
    <HuddleDigest texts={entries.map((e) => e.text)} old={old} onOpen={onOpen}
      meta={at && <time className="muted small" dateTime={at} title={fullTime(at)}>{timeAgo(at)}</time>} />
  );
}

/** One huddle's messages that wait for the ticket's AI, or that it was stopped before reading (then Send and Discard). */
export function WaitingHuddle({ box, ai, steer, stopping, onOpen, onSend, onDiscard, onError }: {
  box: WaitingBox;
  /** The AI's name as the chat writes it. */
  ai: string;
  /** It can be reached in the middle of a turn. */
  steer: boolean;
  stopping: boolean;
  onOpen?: () => void;
  onSend: (id: string) => Promise<unknown>;
  onDiscard: (id: string) => Promise<unknown>;
  onError: (message: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  /** One after another, so they arrive in order. After a failure the rest stay as they are, here in the box. */
  const all = async (act: (id: string) => Promise<unknown>) => {
    setBusy(true);
    try {
      for (const m of box.messages) await act(m.id);
    } catch (e) {
      onError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <HuddleDigest texts={box.messages.map((m) => m.text)} pending onOpen={onOpen}
      meta={<span className="muted small">{box.state === "queued" ? `Waiting · ${ai} reads this ${steer ? "at its next step" : "after its current turn"}` : `Not sent · ${ai} was stopped before reading it`}</span>}>
      {box.state === "unsent" && (
        <div className="queued-actions">
          <button type="button" className="btn primary small" disabled={stopping || busy} onClick={() => void all(onSend)}>Send</button>
          <button type="button" className="btn ghost small" disabled={busy} onClick={() => void all(onDiscard)}>Discard</button>
        </div>
      )}
    </HuddleDigest>
  );
}
