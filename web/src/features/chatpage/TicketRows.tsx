// The tickets under a reply, and the board's news: the state once, the title, "Board · who", and what the user can do: a question is
// answered right there. One that asks for nothing is a single line, and an older place of a ticket is only its name.
import { useDeleted } from "../../hooks/botNames";
import { Fragment, useContext, useEffect, useState } from "react";
import type { PageTicket } from "../../lib/api";
import { useNow } from "../../hooks/useNow";
import { snoozedText } from "../../lib/snooze";
import { sentTime } from "../../lib/time";
import { AvatarFace, useAvatar } from "../avatar/AvatarFace";
import { AnswerHere } from "./AnswerHere";
import { useListed, useRowAnswer } from "./answers";
import { unknownTicket, type NamedTicket, type TicketPlace } from "./chatRows";
import { markDone } from "./markDone";
import { asksElsewhere, askWords, checksItself, checkWords, MatesContext, pausedItself, rowWho, STATE_WORDS } from "./ticketWords";
import type { TicketToOpen } from "./place";

export function MateFace({ who, size }: { who: string; size: number }) {
  return <AvatarFace look={useAvatar(who)} size={size} className={useDeleted(who) ? "gone" : undefined} />;
}

/** When the board said it, at the end of its line. */
export function NewsTime({ at }: { at: string }) {
  const { text, title } = sentTime(at);
  return <time className="tk-time" dateTime={at} title={title}>{text}</time>;
}

/** The board's line about a question comes a few seconds after the ticket asks. Until then the question isn't put under the
 *  older row that names it: it would move away from under the user's finger. */
const NEWS_MS = 8000;
/** Whether the ticket has been like this for so long that no line of news is on its way. */
function useSettled(at: string | null, news: boolean): boolean {
  const wait = news || !at ? 0 : Date.parse(at) + NEWS_MS - Date.now();
  const [, again] = useState(0);
  useEffect(() => {
    if (wait <= 0) return;
    const timer = setTimeout(() => again((n) => n + 1), wait);
    return () => clearTimeout(timer);
  }, [at, wait > 0]);
  return !(wait > 0);
}

/** Whose chat the rows stand in, and the way to a question in another's. */
export interface RowsIn { bot: string; onAsks?: (bot: string, t: TicketToOpen) => void }

export function TicketRows({ list, tickets, place, current, round = 0, chat, onHold, onOpen }: {
  list: NamedTicket[];
  /** Every named ticket as it is now, by `<board>/<id>`. */
  tickets: Record<string, PageTicket>;
  /** What this row shows of a ticket (chatRows.ts, ticketPlaces). */
  place: (key: string) => TicketPlace;
  /** The ticket open beside the chat: its question is answered there. */
  current: string | null;
  /** Counts the times a ticket lay over the chat: the forms then read again what was picked there. */
  round?: number;
  chat: RowsIn;
  /** The user went into this ticket's question, or out of it. */
  onHold?: (key: string, inside: boolean) => void;
  onOpen: (t: TicketToOpen) => void;
}) {
  return (
    <ul className="tks">
      {list.map((n) => {
        const at = place(n.key);
        return at === "none" ? null : at === "name" ? <TicketName key={n.key} n={n} now={tickets[n.key]} onOpen={onOpen} />
          : <Fragment key={n.key}>
            <GaveMe n={n} t={tickets[n.key]} here={chat.bot} />
            <TicketRow n={n} now={tickets[n.key]} current={current === n.key} round={round} chat={chat} onHold={onHold} onOpen={onOpen} />
          </Fragment>;
      })}
    </ul>
  );
}

/** Over a question of the teammate whose chat it is, when another one's chat handed the ticket out. */
function GaveMe({ n, t, here }: { n: NamedTicket; t: PageTicket | undefined; here: string }) {
  const mates = useContext(MatesContext);
  const by = n.news?.what === "asks" && t?.by !== here ? mates.find((m) => m.bot === t?.by) : undefined;
  if (!by) return null;
  const { text, title } = sentTime(t!.byAt ?? "");
  return <li className="tk-from">{by.label} gave me this ticket{text && <> {text.includes(",") ? "on" : "at"} <time dateTime={t!.byAt} title={title}>{text}</time></>}</li>;
}

/** An older place: the chat shows how the ticket is further down. */
function TicketName({ n, now, onOpen }: { n: NamedTicket; now: PageTicket | undefined; onOpen: (t: TicketToOpen) => void }) {
  const title = now?.title ?? n.title;
  return (
    <li className={`tk name${now?.state === "gone" ? " gone" : ""}`}>
      {now?.state === "gone" ? <span className="tk-title">{title}</span>
        : <button type="button" onClick={() => onOpen({ board: n.board, id: n.id })}>{title}</button>}
    </li>
  );
}

function TicketRow({ n, now, current, round, chat, onHold, onOpen }: {
  n: NamedTicket; now: PageTicket | undefined; current: boolean; round: number; chat: RowsIn; onHold?: (key: string, inside: boolean) => void;
  onOpen: (t: TicketToOpen) => void;
}) {
  const [busy, setBusy] = useState(false);
  const mates = useContext(MatesContext);
  const t = now ?? unknownTicket(n);
  const { open: question, there, said, state } = useRowAnswer(t);
  /** The teammate in whose chat it asks: this row only says so. Not once the user answered. */
  const asker = said || !chat.onAsks ? null : asksElsewhere(t, mates, chat.bot);
  const listed = useListed() === n.key;
  const settled = useSettled(t.at, !!n.news);
  const title = t.title ?? n.title;
  const until = state === "snoozed" ? t.snoozedUntil : null;
  const check = state === "waiting" && checksItself(t) ? t.followUp! : null;
  const clock = useNow(!!until || !!check);
  const gone = t.state === "gone";
  const open = () => onOpen({ board: t.board, id: t.id });
  /** Into its card, form or box. */
  const answerThere = () => onOpen({ board: t.board, id: t.id, asked: true });
  /** The question stands here. Once on the page: not while the ticket beside the chat or the list shows it. */
  const here = question && !asker && !current && !listed && settled ? question : null;
  // Answered, or gone another way: nothing is left to hold.
  useEffect(() => (here ? () => onHold?.(n.key, false) : undefined), [!here]);
  // A form says its question itself; what the ticket did stands above it.
  const ask = !said && !asker && (state === "asks" || state === "stuck" || state === "check" || state === "done" || pausedItself(t)) && !here?.form ? askWords(t) : null;
  // A ready plan says what it is above its request to press Start work.
  const above = here?.form || (ask && t.answer && !t.answer.form) ? t.said : null;
  const act = gone || here ? null
    : asker ? <button type="button" className="btn primary" onClick={() => chat.onAsks!(asker.bot, { board: t.board, id: t.id })}>Open {asker.label}'s chat</button>
    : (state === "asks" || there) && !current && !listed ? <button type="button" className="btn primary" aria-label={`Answer: ${title}`} onClick={answerThere}>Answer</button>
    : state === "check" ? <button type="button" className="btn" disabled={busy} aria-label={`Mark done: ${title}`}
        onClick={() => { setBusy(true); void markDone({ board: t.board, id: t.id, title }).finally(() => setBusy(false)); }}>Mark done</button>
    : null;
  const place = [t.boardName, rowWho(t, mates, chat.bot)].filter(Boolean).join(" · ");
  const inside = (
    <>
      {(now || gone) && <span className={`tk-state ${state}`}><i aria-hidden />{until ? snoozedText(until, clock) : STATE_WORDS[state]}{check && ` · ${checkWords(check, clock)}`}</span>}
      <span className="tk-words">
        <span className="tk-title">{title}</span>
        {above && <span className="tk-ask">{above.text}</span>}
        {ask && <span className={state === "done" ? "tk-ask tk-result" : "tk-ask"}>{ask}</span>}
        {above?.ask && <span className="tk-ask"><b>{above.ask}</b></span>}
        {said && <span className="tk-ask tk-said">{said}</span>}
        {asker && <span className="tk-asker"><MateFace who={asker.bot} size={24} /><span><b>{asker.label}</b> has a question for you</span></span>}
        {place && !here && !asker && <span className="tk-place">{place}</span>}
      </span>
      {n.news && <NewsTime at={n.news.at} />}
    </>
  );
  // With its next check in the state's words the title needs a line of its own.
  return (
    <li className={`tk${ask || act || said || here || check ? " full" : ""}${gone ? " gone" : ""}${current ? " cur" : ""}${asker ? " elsewhere" : act ? " has-act" : ""}${here ? " asking" : ""}`} data-tk={n.key}
      onFocus={here && onHold ? (e) => { if ((e.target as Element).closest(".tk-answer")) onHold(n.key, true); } : undefined}
      // Another window in front takes the keyboard too: the user is still in this question.
      onBlur={here && onHold ? (e) => { if (!e.currentTarget.contains(e.relatedTarget) && document.hasFocus()) onHold(n.key, false); } : undefined}>
      {gone ? <span className="tk-go">{inside}</span>
        : <button type="button" className="tk-go" aria-current={current || undefined} onClick={open}>{inside}</button>}
      {here && <AnswerHere key={round} t={t} answer={here} />}
      {here && place && <span className="tk-place">{place}</span>}
      {act}
    </li>
  );
}
