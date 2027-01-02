// The rows of a chat: messages, replies with their tickets, the board's news and reminders. Drawn the same in the live chat
// and around a search's hit.
import { Fragment, memo, useMemo, useState, type ReactNode } from "react";
import { KeyHint } from "../../components/KeyHint";
import { toast } from "../../components/toast";
import { CheckIcon, ClockIcon } from "../../components/icons";
import { api, type PageTicket, type PageVisit, type VisitDone } from "../../lib/api";
import { enterSends } from "../../lib/enterSends";
import { UserText } from "../chat/ChatParts";
import { ReplyActions, StepsLine, TimeDivider, Turn } from "../chat/ConvTurn";
import { ToolRows } from "../chat/ToolRows";
import { UserMessage } from "../chat/MessageActions";
import { Markdown } from "../chat/Transcript";
import { useChatSimpler } from "../ticket/Simpler";
import { replyText, simplifiable } from "../ticket/simplifyText";
import { ReplyCard, type CardUse } from "./ReplyCards";
import { FreshLine, type LineUse } from "./FreshStart";
import { NewsFold } from "./NewsFold";
import { foldable, ruleChanged, splitReplies, stepsParts, ticketPlaces, withoutIds, type ChatRow, type NamedTicket } from "./chatRows";
import { ReminderActions } from "./ReminderActions";
import { TicketRows } from "./TicketRows";
import { visitKey, VisitRows, VisitsDone, type VisitUse } from "./Visits";
import { AskedRow, ExchangeDialog, type ExchangeAt } from "./Exchange";
import { EarlierChat } from "../chat/EarlierChat";
import type { TicketToOpen } from "./place";

/** Drawn again only when the words change: live text comes many times a second. */
export const Words = memo(function Words({ text, writing }: { text: string; writing?: boolean }) {
  return <div className={`reply-text${writing ? " writing" : ""}`}><Markdown text={text} drafts /></div>;
});
export const shownReply = (text: string) => replyText(splitReplies(text).text);
/** The number of a reply's row, in its uuid `<bot>-<row>-reply`: where its steps and a plainer version are kept. */
const rowOf = (uuid: string) => Number(/-(\d+)-reply$/.exec(uuid)?.[1]);

export function ChatEntries({ rows, home, tickets, current, later, round, hit, seen, onOpenTicket, onAsks, onChange, onPressed, retry, cut, under, before, visits, line, who }: {
  rows: ChatRow[];
  /** The board the chats are kept on. */
  home: string;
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
  /** A card was pressed: the chat is read again. */
  onPressed: () => void;
  /** Send the question of a reply that was cut off again. */
  retry?: { run: (token: string) => void; off: boolean };
  /** Why the newest reply was cut off, when that is known; null: it goes on by itself, so nothing is said here. */
  cut?: string | null;
  /** Under the newest reply (suggested answers). */
  under?: ReactNode;
  /** What stands over row `i`: the messages to someone else that wait for a yes. */
  before?: (i: number) => ReactNode;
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
  const simpler = useChatSimpler(home, `home${who.bot}`, who.label);
  const newest = useMemo(() => {
    const last = (k: "keys" | "connect") => rows.flatMap((r) => (r.kind === "reply" ? r.e.cards ?? [] : [])).findLast((c) => c[k])?.uuid;
    return { keys: last("keys"), connect: last("connect") };
  }, [rows]);
  const use: CardUse = { home, bot: who.bot, onOpenTicket, onPressed, newest };
  /** A reply as a ticket's: what it did, its words, its cards. Then what the Chat page has beside them: its tickets and visits. */
  const reply = (r: Extract<ChatRow, { kind: "reply" }>, i: number, mark: boolean, aside: (inner: ReactNode, start?: boolean, entry?: string) => ReactNode) => {
    const { e } = r, words = e.text === null ? "" : shownReply(e.text), plain = simpler.textFor(r.uuid) ?? words;
    const cutOff = e.incomplete && !(cut === null && r.uuid === lastReply);
    const going = visits ? away.filter((v) => sentBy(v.asked) === r.uuid) : [];
    const named = list(r, i);
    let first = r.layout.start || rows[i - 1]?.kind !== "reply";
    // The name line goes to whatever comes first, and the reply's address to its words, else to that first part.
    const start = () => { const f = first; first = false; return f; };
    const said = !!words || !!cutOff;
    let placed = said;
    const entry = () => { const at = placed ? undefined : r.uuid; placed = true; return at; };
    const hit = (on: boolean) => (mark && on ? "chatp-hit" : undefined);
    // Its short messages fold away with the steps once the answer is there.
    const did = e.steps ?? [], notes = (e.said ?? []).map((m) => ({ ...m, text: shownReply(m.text) })).filter((m) => m.text);
    const steps = did.length + notes.length > 0 && (() => { const at = entry(); return (
      <Turn start={start()} at={r.at} entry={at} className={hit(!!at)}>
        <StepsLine items={did} before={e.stepsLeft} messages={notes.length} live={false}>
          {stepsParts(did, notes).map((p, k) => "said" in p ? <div key={k} className="steps-said"><Markdown text={p.said} /></div> : (
            <ToolRows key={k} slug={home} ticketId={`chat:home${who.bot}`} live={false} load={(id) => api.chatTool(home, `home${who.bot}`, id, rowOf(r.uuid))}
              items={p.steps.map((t, n) => ({ key: `${r.uuid}-${p.from + n}`, label: t.text, toolUseId: t.id, error: t.error }))} />
          ))}
        </StepsLine>
      </Turn>
    ); })();
    return <>
      {steps}
      {said && <Turn start={start()} at={r.at} entry={r.uuid} className={hit(true)}>
        {words && <Words text={plain} />}
        {cutOff && (
          <div className="error-line" role="note">
            <span className="error-why">{(r.uuid === lastReply && cut) || "This reply was cut off."}</span>
            {e.retry && retry && <span className="error-actions">
              <button type="button" className="act-btn" disabled={retry.off} onClick={() => retry.run(e.retry!)}>Retry</button>
            </span>}
          </div>
        )}
        {words && <ReplyActions text={() => withoutIds(plain)} newest={r.uuid === lastReply} lastOfTurn={r.layout.lastReply} active={simpler.active(r.uuid)}
          simpler={simplifiable({ role: "assistant", kind: "text", text: words }) ? simpler.link(r.uuid) : undefined} />}
      </Turn>}
      {e.cards?.map((c) => { const at = entry(); return <Turn key={c.uuid} start={start()} at={r.at} entry={at} className={hit(!!at)}><ReplyCard c={c} at={r.at} use={use} /></Turn>; })}
      {(named || going.length > 0 || e.visited || e.saved) && aside(<>
        {named}
        {visits && going.length > 0 && <VisitRows list={going} use={visits} onOpen={open} />}
        {e.visited && <VisitsDone list={e.visited} at={r.at} use={visits} again={again} newest={(k) => lastVisit.get(k) === r.uuid} onOpen={open} />}
        {e.saved && (
          <div className="chatp-saved">
            <CheckIcon size={14} aria-hidden />{ruleChanged(e.saved) ? <div>{e.saved.split("\n").map((l, n) => <div key={n}>{l}</div>)}</div> : <span title={e.saved}>Saved</span>}
            <button type="button" className="link-btn" onClick={onChange}>Change</button>
          </div>
        )}
      </>, start(), entry() ?? "")}
    </>;
  };
  const loose = away.filter((v) => !sentBy(v.asked));
  return <>{rows.map((r, i) => {
    const mark = r.kind === "news" ? r.list.some((n) => n.uuid === hit) : r.uuid === hit;
    // What isn't said in words stands beside the bubbles: the last one keeps the face.
    const aside = (inner: ReactNode, start = false, entry: string | undefined = r.uuid) => (
      <Turn start={start} avatar={null} name={r.kind === "news" ? "The board" : undefined} at={r.at} entry={entry || undefined} className={`no-av chatp-rows${mark && entry ? " chatp-hit" : ""}`}>{inner}</Turn>
    );
    return (
      <Fragment key={r.uuid}>
        {before?.(i)}
        {r.layout.divider && <TimeDivider label={r.layout.divider} />}
        {r.kind === "fresh" ? <FreshLine e={r.e} use={line} /> : r.kind === "user" ? (
          r.e.queued ? <Queued text={r.e.text} entry={r.uuid} answered={r.e.answered} />
          : <UserMessage at={r.at} text={r.e.text} entry={r.uuid} off={null} seen={r.uuid === lastUser ? seen : undefined} className={mark ? "chatp-hit" : undefined}
              onError={(m) => toast(m, { tone: "error" })}>{r.e.answered && <Answers title={r.e.answered} />}<UserText text={r.e.text} commands={null} /></UserMessage>
        ) : r.kind === "reply" ? reply(r, i, mark, aside)
          : r.kind === "news" ? aside(news(r, i, mark))
          : r.kind === "asked" ? aside(<AskedRow e={r.e} label={who.label} onOpen={setExchange} />)
          : <Turn start at={r.at} entry={r.uuid} className={mark ? "chatp-hit" : undefined} sub={<span className="reminder-label"><ClockIcon size={12} aria-hidden />Reminder</span>}
              footer={r.e.reminder && <ReminderActions bot={who.bot} id={r.uuid} initial={r.e.reminder} />}>
              <Words text={r.e.text} />
            </Turn>}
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

/** A message that waits for the reply before it. `waitsFor`: when it goes out, if a limit or a sign-out stopped that one.
 *  `change`, `back`: until then the user can write it again or take it back, as in a ticket. Both throw when it is too late. */
export function Queued({ text, entry, answered, waitsFor = "goes after this reply", change, back }: {
  text: string; entry?: string; answered?: string; waitsFor?: string; change?: (text: string) => Promise<void>; back?: () => Promise<void>;
}) {
  const [editing, setEditing] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const act = async (p: Promise<void>) => {
    setBusy(true);
    try { await p; setEditing(null); } catch (e) { toast((e as Error).message, { tone: "error" }); } finally { setBusy(false); }
  };
  const save = () => { if (editing?.trim() && !busy) void act(change!(editing.trim())); };
  return (
    <div className="me-wrap" data-entry={entry}>
      <div className={`conv-msg user pending${change ? " unsent" : ""}${editing !== null ? " editing" : ""}`}>
        {editing !== null ? <>
          <textarea className="queued-edit" rows={3} autoFocus aria-label="Change your message" value={editing} readOnly={busy} onChange={(e) => setEditing(e.target.value)}
            onFocus={(e) => e.target.setSelectionRange(e.target.value.length, e.target.value.length)}
            onKeyDown={(e) => {
              if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setEditing(null); }
              else if (enterSends(e)) { e.preventDefault(); save(); }
            }} />
          <div className="queued-actions">
            <button type="button" className="btn primary small" disabled={busy || !editing.trim()} onClick={save}>Save<KeyHint keys="↵" /></button>
            <button type="button" className="btn ghost small" disabled={busy} onClick={() => setEditing(null)}>Cancel<KeyHint keys="Esc" /></button>
          </div>
        </> : <>
          {answered && <Answers title={answered} />}<UserText text={text} commands={null} />
          {change && back && (
            <div className="queued-actions">
              <button type="button" className="btn small" disabled={busy} onClick={() => setEditing(text)}>Edit</button>
              <button type="button" className="btn ghost small" disabled={busy} onClick={() => void act(back())}>Take back</button>
            </div>
          )}
        </>}
      </div>
      <div className="me-meta"><ClockIcon size={12} aria-hidden />Waiting · {waitsFor}</div>
    </div>
  );
}
