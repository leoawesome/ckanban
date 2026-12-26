// The tickets under a reply, and the board's news: the state once, the title, "Board · who", and what the user can do. One
// that asks for nothing is a single line.
import { useContext, useState } from "react";
import type { PageTicket } from "../../lib/api";
import { sentTime } from "../../lib/time";
import { AvatarFace, useAvatar } from "../avatar/AvatarFace";
import { PAST_WORDS, unknownTicket, type NamedTicket } from "./chatRows";
import { markDone } from "./markDone";
import { MatesContext, rowWho, STATE_WORDS } from "./ticketWords";

export function MateFace({ who, size }: { who: string; size: number }) {
  return <AvatarFace look={useAvatar(who)} size={size} />;
}

/** When the board said it, at the end of its line. */
export function NewsTime({ at }: { at: string }) {
  const { text, title } = sentTime(at);
  return <time className="tk-time" dateTime={at} title={title}>{text}</time>;
}

export function TicketRows({ list, tickets, newest, current, onOpen }: {
  list: NamedTicket[];
  /** Every named ticket as it is now, by `<board>/<id>`. */
  tickets: Record<string, PageTicket>;
  /** These rows are the last ones that name this ticket: what it asks and its button show only there. */
  newest: (key: string) => boolean;
  /** The ticket open beside the chat. */
  current: string | null;
  onOpen: (t: Pick<PageTicket, "board" | "id">) => void;
}) {
  return (
    <ul className="tks">
      {list.map((n) => <TicketRow key={n.key} n={n} now={tickets[n.key]} newest={newest(n.key)} current={current === n.key} onOpen={onOpen} />)}
    </ul>
  );
}

function TicketRow({ n, now, newest, current, onOpen }: {
  n: NamedTicket; now: PageTicket | undefined; newest: boolean; current: boolean; onOpen: (t: Pick<PageTicket, "board" | "id">) => void;
}) {
  const [busy, setBusy] = useState(false);
  const mates = useContext(MatesContext);
  const t = now ?? unknownTicket(n);
  const title = t.title ?? n.title;
  const gone = t.state === "gone";
  const open = () => onOpen({ board: t.board, id: t.id });
  // An older line of the board, or one whose ticket isn't read yet, tells what happened then.
  const past = !gone && n.news && (!newest || !now) ? PAST_WORDS[n.news.what] : null;
  const state = past ?? (now || gone ? STATE_WORDS[t.state] : null);
  const ask = newest && (t.state === "asks" || t.state === "stuck" || t.state === "check") ? t.ask : null;
  const act = !newest || gone ? null
    : t.state === "asks" && !current ? <button type="button" className="btn primary" aria-label={`Answer: ${title}`} onClick={open}>Answer</button>
    : t.state === "check" ? <button type="button" className="btn" disabled={busy} aria-label={`Mark done: ${title}`}
        onClick={() => { setBusy(true); void markDone({ board: t.board, id: t.id, title }).finally(() => setBusy(false)); }}>Mark done</button>
    : null;
  const place = [t.boardName, rowWho(t, mates)].filter(Boolean).join(" · ");
  const inside = (
    <>
      {state && <span className={`tk-state ${past ? "past" : t.state}`}><i aria-hidden />{state}</span>}
      <span className="tk-words">
        <span className="tk-title">{title}</span>
        {ask && <span className="tk-ask">{ask}</span>}
        {place && <span className="tk-place">{place}</span>}
      </span>
      {n.news && <NewsTime at={n.news.at} />}
    </>
  );
  return (
    <li className={`tk${ask || act ? " full" : ""}${gone ? " gone" : ""}${current ? " cur" : ""}${act ? " has-act" : ""}`}>
      {gone ? <span className="tk-go">{inside}</span>
        : <button type="button" className="tk-go" aria-current={current || undefined} onClick={open}>{inside}</button>}
      {act}
    </li>
  );
}
