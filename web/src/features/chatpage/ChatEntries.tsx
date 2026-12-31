// The rows of a chat: messages, replies with their tickets, the board's news and reminders. Drawn the same in the live chat
// and around a search's hit.
import { Fragment, memo, useState, type ReactNode } from "react";
import { toast } from "../../components/toast";
import { CheckIcon, ClockIcon } from "../../components/icons";
import type { PageTicket, PageVisit, VisitDone } from "../../lib/api";
import { ReplyActions, TimeDivider, Turn } from "../chat/ConvTurn";
import { UserMessage } from "../chat/MessageActions";
import { Markdown } from "../chat/Transcript";
import { replyText } from "../ticket/simplifyText";
import { FreshLine, type LineUse } from "./FreshStart";
import { NewsFold } from "./NewsFold";
import { foldable, ruleChanged, splitReplies, ticketPlaces, withoutIds, type ChatRow, type NamedTicket } from "./chatRows";
import { NewsTime, TicketRows } from "./TicketRows";
import { visitKey, VisitRows, VisitsDone, type VisitUse } from "./Visits";
import { AskedRow, ExchangeDialog, type ExchangeAt } from "./Exchange";
import { EarlierChat } from "../chat/EarlierChat";
import type { TicketToOpen } from "./place";

/** Drawn again only when the words change: live text comes many times a second. */
export const Words = memo(function Words({ text, writing }: { text: string; writing?: boolean }) {
  return <div className={`reply-text${writing ? " writing" : ""}`}><Markdown text={text} drafts /></div>;
});
export const shownReply = (text: string) => replyText(splitReplies(text).text);

export function ChatEntries({ rows, tickets, current, later, round, hit, seen, onOpenTicket, onAsks, onChange, retry, cut, under, visits, line, who }: {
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
  /** Opens another teammate's chat at this ticket's question. */
  onAsks: (bot: string, t: TicketToOpen) => void;
  /** Change beside "Saved": what the teammate keeps in mind. */
  onChange: () => void;
  /** Send the question of a reply that was cut off again. */
  retry?: { run: (token: string) => void; off: boolean };
  /** Why the newest reply was cut off, when that is known; null: it goes on by itself, so nothing is said here. */
  cut?: string | null;
  /** Under the newest reply (suggested answers). */
  under?: ReactNode;
  /** The teammate's visits to other boards. Left out around a search's hit: nothing can be pressed there. */
  visits?: VisitUse;
  /** The newest fresh start: its line shows and hides what stands above it. */
  line?: LineUse;
  /** Whose chat it is. */
  who: { bot: string; label: string };
}) {
  /** The question the user is in: it keeps its row while the chat goes on below it. */
  const [held, setHeld] = useState<{ key: string; row: string } | null>(null);
  const place = ticketPlaces(rows, later, held);
  const lastUser = rows.findLast((r) => r.kind === "user")?.uuid;
  const lastReply = rows.findLast((r) => r.kind === "reply")?.uuid;
  /** Where each visit stands last, and what was done on the one that is open. */
  const lastVisit = new Map(rows.flatMap((r) => (r.kind === "reply" ? (r.e.visited ?? []).map((v): [string, string] => [visitKey(v), r.uuid]) : [])));
  const [visit, setVisit] = useState<VisitDone | null>(null);
  const [exchange, setExchange] = useState<ExchangeAt | null>(null);
  const open = (v: Pick<PageVisit, "board" | "chat" | "to"> & { name: string }) => (v.to ? setExchange({ board: v.board, chat: v.chat, names: [who.label, v.to.label] }) : setVisit(v as VisitDone));
  // Tried again it goes on in its place under that answer; else a visit stands under the reply that sent it.
  const again = (v: PageVisit) => rows.some((r) => r.kind === "reply" && r.uuid === lastVisit.get(visitKey(v)) && v.asked <= Date.parse(r.at) && r.e.visited!.some((d) => visitKey(d) === visitKey(v) && d.state === "failed"));
  const away = (visits?.live ?? []).filter((v) => !again(v));
  const sentBy = (asked: number) => rows.findLast((r) => r.kind === "reply" && r.e.asked === asked)?.uuid;
  const list = (r: ChatRow, i: number, some: NamedTicket[] = r.tickets) => some.some((t) => place(t.key, i) !== "none") && (
    <TicketRows list={some} tickets={tickets} place={(k) => place(k, i)} current={current} round={round} chat={{ bot: who.bot, onAsks }} onOpen={onOpenTicket}
      onHold={(key, inside) => setHeld((h) => (h?.key === key && h.row === r.uuid ? (inside ? h : null) : inside ? { key, row: r.uuid } : h))} />
  );
  /** The board's news: two or more that ask nothing stand in one line. What needs the user is never folded. */
  const news = (r: ChatRow, i: number, mark: boolean) => {
    const calm = r.tickets.filter((t) => foldable(tickets[t.key]));
    if (calm.length < 2) return list(r, i);
    return <><NewsFold list={calm} tickets={tickets} open={mark}>{list(r, i, calm)}</NewsFold>{list(r, i, r.tickets.filter((t) => !calm.includes(t)))}</>;
  };
  const loose = away.filter((v) => !sentBy(v.asked));
  return <>{rows.map((r, i) => {
    const mark = r.kind === "news" ? r.list.some((n) => n.uuid === hit) : r.uuid === hit;
    // One face for each answer, on its name line; the board's lines and reminders have none.
    const start = r.kind === "reply" && (r.layout.start || rows[i - 1]?.kind !== "reply");
    const turn = (inner: ReactNode) => (
      <Turn start={start} avatar={start ? undefined : null} name={r.kind === "news" ? "The board" : undefined} at={r.at} entry={r.uuid} className={mark ? "chatp-hit" : undefined}>{inner}</Turn>
    );
    return (
      <Fragment key={r.uuid}>
        {r.layout.divider && <TimeDivider label={r.layout.divider} />}
        {r.kind === "fresh" ? <FreshLine e={r.e} use={line} /> : r.kind === "user" ? (
          r.e.queued ? <Queued text={r.e.text} entry={r.uuid} answered={r.e.answered} />
          : <UserMessage copyIcon at={r.at} text={r.e.text} entry={r.uuid} off={null} seen={r.uuid === lastUser ? seen : undefined} className={mark ? "chatp-hit" : undefined}
              onError={(m) => toast(m, { tone: "error" })}>{r.e.answered && <Answers title={r.e.answered} />}<Markdown text={r.e.text} /></UserMessage>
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
            {visits && away.some((v) => sentBy(v.asked) === r.uuid) && <VisitRows list={away.filter((v) => sentBy(v.asked) === r.uuid)} use={visits} onOpen={open} />}
            {r.e.visited && <VisitsDone list={r.e.visited} at={r.at} use={visits} again={again} newest={(k) => lastVisit.get(k) === r.uuid} onOpen={open} />}
            {r.e.saved && (
              <div className="chatp-saved">
                <CheckIcon size={14} aria-hidden />{ruleChanged(r.e.saved) ? <div>{r.e.saved.split("\n").map((l, n) => <div key={n}>{l}</div>)}</div> : <span title={r.e.saved}>Saved</span>}
                <button type="button" className="link-btn" onClick={onChange}>Change</button>
              </div>
            )}
            {r.e.text !== null && shownReply(r.e.text) && <ReplyActions copyIcon text={() => withoutIds(shownReply(r.e.text!))} newest={r.uuid === lastReply} lastOfTurn={r.layout.lastReply} />}
          </>,
        ) : r.kind === "news" ? turn(news(r, i, mark))
          : r.kind === "asked" ? turn(<AskedRow e={r.e} label={who.label} onOpen={setExchange} />)
          : turn(<div className="reply-text chatp-remind"><ClockIcon size={16} aria-hidden /><span><b>Reminder</b> {r.e.text}</span><NewsTime at={r.at} /></div>)}
        {r.uuid === lastReply && under}
      </Fragment>
    );
  })}
  {/* Its reply is still being written, or stands further up than what is loaded. */}
  {visits && loose.length > 0 && <Turn start={false} avatar={null} className="no-av"><VisitRows list={loose} use={visits} onOpen={open} /></Turn>}
  {visit && <EarlierChat slug={visit.board} ticketId={visit.chat} visit title={`Visit to ${visit.name}`} onClose={() => setVisit(null)} />}
  {exchange && <ExchangeDialog key={visitKey(exchange)} bot={who.bot} x={exchange} count={visits?.live.find((v) => visitKey(v) === visitKey(exchange))?.messages} onClose={() => setExchange(null)} />}
  </>;
}

/** Over the user's words: the saved question they answer. */
const Answers = ({ title }: { title: string }) => <span className="chatp-answers">Answer to: {title}</span>;

/** A message that waits for the reply before it. `waitsFor`: when it goes out, if a limit or a sign-out stopped that one. */
export function Queued({ text, entry, answered, waitsFor = "goes after this reply" }: { text: string; entry?: string; answered?: string; waitsFor?: string }) {
  return (
    <div className="me-wrap" data-entry={entry}>
      <div className="conv-msg user pending">{answered && <Answers title={answered} />}<Markdown text={text} /></div>
      <div className="me-meta"><ClockIcon size={12} aria-hidden />Waiting · {waitsFor}</div>
    </div>
  );
}
