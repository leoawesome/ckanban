// The tickets under a reply or a news line: face, title, "Board · state" as the ticket is now, and what the user can do.
import { useState } from "react";
import { ChevronRightIcon } from "../../components/icons";
import type { PageTicket } from "../../lib/api";
import { AvatarFace, useAvatar } from "../avatar/AvatarFace";
import { unknownTicket, type NamedTicket } from "./chatRows";
import { markDone } from "./markDone";
import { STATE_WORDS } from "./ticketWords";

export function MateFace({ who, size }: { who: string; size: number }) {
  return <AvatarFace look={useAvatar(who)} size={size} />;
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
      {list.map((n) => <TicketRow key={n.key} t={tickets[n.key] ?? unknownTicket(n)} was={n.title} known={!!tickets[n.key]} newest={newest(n.key)} current={current === n.key} onOpen={onOpen} />)}
    </ul>
  );
}

function TicketRow({ t, was, known, newest, current, onOpen }: {
  t: PageTicket; was: string; known: boolean; newest: boolean; current: boolean; onOpen: (t: Pick<PageTicket, "board" | "id">) => void;
}) {
  const [busy, setBusy] = useState(false);
  const title = t.title ?? was;
  const gone = t.state === "gone";
  const open = () => onOpen({ board: t.board, id: t.id });
  const ask = newest && (t.state === "asks" || t.state === "stuck" || t.state === "check") ? t.ask : null;
  const inside = (
    <>
      <span className="tk-face" aria-hidden>{t.who && <MateFace who={t.who} size={28} />}</span>
      <span className="tk-text">
        <span className="tk-title">{title}</span>
        {ask && <span className="tk-ask">{ask}</span>}
        {(known || gone) && <span className="tk-meta">{t.boardName && <>{t.boardName} · </>}<span className={`tk-state ${t.state}`}>{STATE_WORDS[t.state]}</span></span>}
      </span>
    </>
  );
  if (gone) return <li className="tk gone"><span className="tk-go">{inside}</span></li>;
  const act = !newest ? null
    : t.state === "asks" && !current ? <button type="button" className="btn primary" aria-label={`Answer: ${title}`} onClick={open}>Answer</button>
    : t.state === "check" ? <button type="button" className="btn" disabled={busy} aria-label={`Mark done: ${title}`}
        onClick={() => { setBusy(true); void markDone({ board: t.board, id: t.id, title }).finally(() => setBusy(false)); }}>Mark done</button>
    : null;
  return (
    <li className={`tk${current ? " cur" : ""}${act ? " has-act" : ""}`}>
      <button type="button" className="tk-go" aria-current={current || undefined} onClick={open}>{inside}{!act && <ChevronRightIcon size={14} className="tk-chev" aria-hidden />}</button>
      {act}
    </li>
  );
}
