// The rows of a chat: messages, replies with their tickets, the board's news and reminders. Drawn the same in the live chat
// and around a search's hit.
import { Fragment, memo, useState, type ReactNode } from "react";
import { toast } from "../../components/toast";
import { CheckIcon, ClockIcon } from "../../components/icons";
import type { PageTicket } from "../../lib/api";
import { ReplyActions, TimeDivider, Turn } from "../chat/ConvTurn";
import { UserMessage } from "../chat/MessageActions";
import { Markdown } from "../chat/Transcript";
import { replyText } from "../ticket/simplifyText";
import { ruleChanged, splitReplies, ticketPlaces, withoutIds, type ChatRow } from "./chatRows";
import { NewsTime, TicketRows } from "./TicketRows";
import type { TicketToOpen } from "./place";

/** Drawn again only when the words change: live text comes many times a second. */
export const Words = memo(function Words({ text, writing }: { text: string; writing?: boolean }) {
  return <div className={`reply-text${writing ? " writing" : ""}`}><Markdown text={text} drafts /></div>;
});
export const shownReply = (text: string) => replyText(splitReplies(text).text);

export function ChatEntries({ rows, tickets, current, later, round, hit, seen, onOpenTicket, onChange, retry, cut, under }: {
  rows: ChatRow[];
  tickets: Record<string, PageTicket>;
  current: string | null;
  /** Tickets the chat names again below these rows. */
  later?: ReadonlySet<string>;
  /** Counts the times a ticket lay over the chat (TicketRows). */
  round?: number;
  /** The entry a search found: marked. */
  hit?: string;
  /** The teammate that read the last message. */
  seen?: string;
  onOpenTicket: (t: TicketToOpen) => void;
  /** Change beside "Saved": what the teammate keeps in mind. */
  onChange: () => void;
  /** Send the question of a reply that was cut off again. */
  retry?: { run: (token: string) => void; off: boolean };
  /** Why the newest reply was cut off, when that is known; null: it goes on by itself, so nothing is said here. */
  cut?: string | null;
  /** Under the newest reply (suggested answers). */
  under?: ReactNode;
}) {
  /** The question the user is in: it keeps its row while the chat goes on below it. */
  const [held, setHeld] = useState<{ key: string; row: string } | null>(null);
  const place = ticketPlaces(rows, later, held);
  const lastUser = rows.findLast((r) => r.kind === "user")?.uuid;
  const lastReply = rows.findLast((r) => r.kind === "reply")?.uuid;
  const list = (r: ChatRow, i: number) => r.tickets.some((t) => place(t.key, i) !== "none") && (
    <TicketRows list={r.tickets} tickets={tickets} place={(k) => place(k, i)} current={current} round={round} onOpen={onOpenTicket}
      onHold={(key, inside) => setHeld((h) => (h?.key === key && h.row === r.uuid ? (inside ? h : null) : inside ? { key, row: r.uuid } : h))} />
  );
  return rows.map((r, i) => {
    const mark = r.kind === "news" ? r.list.some((n) => n.uuid === hit) : r.uuid === hit;
    // One face for each answer, on its name line; the board's lines and reminders have none.
    const start = r.kind === "reply" && (r.layout.start || rows[i - 1]?.kind !== "reply");
    const turn = (inner: ReactNode) => (
      <Turn start={start} avatar={start ? undefined : null} name={r.kind === "news" ? "The board" : undefined} at={r.at} entry={r.uuid} className={mark ? "chatp-hit" : undefined}>{inner}</Turn>
    );
    return (
      <Fragment key={r.uuid}>
        {r.layout.divider && <TimeDivider label={r.layout.divider} />}
        {r.kind === "user" ? (
          r.e.queued ? <Queued text={r.e.text} entry={r.uuid} />
          : <UserMessage at={r.at} text={r.e.text} entry={r.uuid} off={null} seen={r.uuid === lastUser ? seen : undefined} className={mark ? "chatp-hit" : undefined}
              onError={(m) => toast(m, { tone: "error" })}><Markdown text={r.e.text} /></UserMessage>
        ) : r.kind === "reply" ? turn(
          <>
            {r.e.text !== null && shownReply(r.e.text) && <Words text={shownReply(r.e.text)} />}
            {r.e.incomplete && !(cut === null && r.uuid === lastReply) && (
              <div className="error-line" role="note">
                <span className="error-why">{(r.uuid === lastReply && cut) || "This reply was cut off."}</span>
                {r.e.retry && retry && <span className="error-actions">
                  <button type="button" className="act-btn" disabled={retry.off} onClick={() => retry.run((r.e as { retry: string }).retry)}>Retry</button>
                </span>}
              </div>
            )}
            {list(r, i)}
            {r.e.saved && (
              <div className="chatp-saved">
                <CheckIcon size={14} aria-hidden />{ruleChanged(r.e.saved) ? <div>{r.e.saved.split("\n").map((l, n) => <div key={n}>{l}</div>)}</div> : <span title={r.e.saved}>Saved</span>}
                <button type="button" className="link-btn" onClick={onChange}>Change</button>
              </div>
            )}
            {r.e.text !== null && shownReply(r.e.text) && <ReplyActions text={() => withoutIds(shownReply(r.e.text!))} newest={r.uuid === lastReply} lastOfTurn={r.layout.lastReply} />}
          </>,
        ) : r.kind === "news" ? turn(list(r, i))
          : turn(<div className="reply-text chatp-remind"><ClockIcon size={16} aria-hidden /><span><b>Reminder</b> {r.e.text}</span><NewsTime at={r.at} /></div>)}
        {r.uuid === lastReply && under}
      </Fragment>
    );
  });
}

/** A message that waits for the reply before it. `goesOn`: at a usage limit, when it goes out. */
export function Queued({ text, entry, goesOn }: { text: string; entry?: string; goesOn?: string }) {
  return (
    <div className="me-wrap" data-entry={entry}>
      <div className="conv-msg user pending"><Markdown text={text} /></div>
      <div className="me-meta"><ClockIcon size={12} aria-hidden />{goesOn ? `Waiting · goes on at ${goesOn}` : "Waiting · goes after this reply"}</div>
    </div>
  );
}
