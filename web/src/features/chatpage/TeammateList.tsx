import { useEffect, useRef, useState, type ReactNode } from "react";
import { PlusIcon, StarIcon } from "../../components/icons";
import type { PageChat, PageTicket } from "../../lib/api";
import { fullTime, plainPreview, sentTime } from "../../lib/time";
import { AddTeammate } from "./AddTeammate";
import { oneLine } from "./chatRows";
import { MateFace } from "./TicketRows";
import { countGroups, needsText } from "./ticketWords";
import type { ChatPageData } from "./useChatPage";

/** The last thing said, in one line. The board's own line names its ticket, so it says what happened with it. */
export function lastText({ last }: PageChat): string {
  if (!last) return "Nothing said yet";
  if (last.from === "you") return `You: ${plainPreview(last.text)}`;
  if (last.from === "teammate") return oneLine(last.text);
  const t = last.text;
  switch (last.what) {
    case "asks": return `Needs you: ${t}`;
    case "ready": return `Ready to check: ${t}`;
    case "stuck": return `Stuck: ${t}`;
    case "done": return `Done: ${t}`;
    case "reminder": return `Reminder: ${t}`;
    default: return t;
  }
}

/** Today the time, another day only the day: the column is narrow. */
const when = (at: string) => sentTime(at).text.split(",")[0];

/** The teammates with a chat here: the left column on a computer, a row of chips on a phone. */
export function TeammateList({ page, chat, tickets, phone, onPick, foot }: {
  page: ChatPageData;
  /** The chat showing. */
  chat: PageChat | null;
  /** For "1 needs you" and "2 working": the tickets this chat handed out (`by`). */
  tickets: PageTicket[] | null;
  phone: boolean;
  onPick: (bot: string) => void;
  /** Computers: what stands under the list. */
  foot?: ReactNode;
}) {
  const [adding, setAdding] = useState(false);
  const chats = page.state?.chats ?? [];
  const row = useRef<HTMLDivElement>(null);
  // The chip of the chat showing stays in view.
  useEffect(() => { row.current?.querySelector("[aria-current]")?.scrollIntoView?.({ inline: "center", block: "nearest" }); }, [chat?.bot]);
  const add = <button type="button" className={phone ? "chatp-chip add" : "icon-btn"} aria-label="Add a teammate" title="Add a teammate" onClick={() => setAdding(true)}><PlusIcon size={16} /></button>;
  const items = chats.map((c) => {
    const n = tickets ? countGroups(tickets, c.bot) : null;
    const state = n?.needs ? { cls: "needs", text: needsText(n.needs) } : n?.working ? { cls: "working", text: `${n.working} working` } : null;
    const current = c.bot === chat?.bot ? "true" as const : undefined;
    const fresh = c.fresh > 0 && <span className="chatp-fresh" aria-hidden>{c.fresh > 99 ? "99+" : c.fresh}</span>;
    const says = [c.main && "your main teammate", state?.text, c.fresh > 0 && `${c.fresh} new`].filter(Boolean).join(", ");
    if (phone) return (
      <button key={c.bot} type="button" className="chatp-chip" aria-current={current} aria-label={says ? `${c.label}, ${says}` : c.label} onClick={() => onPick(c.bot)}>
        <span className="chatp-chip-face"><MateFace who={c.bot} size={32} />{state?.cls === "needs" && <i className="chatp-dot" aria-hidden />}</span>
        <span className="chatp-chip-name">{c.label}</span>
        {c.main && <StarIcon size={14} aria-hidden />}{fresh}
      </button>
    );
    return (
      <button key={c.bot} type="button" className="chatp-mate" aria-current={current} onClick={() => onPick(c.bot)}>
        <MateFace who={c.bot} size={44} />
        <span className="chatp-mate-text">
          <span className="chatp-mate-name"><b>{c.label}</b>{c.main && <span className="chatp-main"><StarIcon size={12} aria-hidden />Main</span>}</span>
          <small>{c.running ? "Writing…" : lastText(c)}</small>
        </span>
        <span className="chatp-mate-side">
          {c.last && <time dateTime={c.last.at} title={fullTime(c.last.at)}>{when(c.last.at)}</time>}
          <span>{state && <i className={state.cls}>{state.text}</i>}{fresh}{c.fresh > 0 && <span className="sr-only">, {c.fresh} new</span>}</span>
        </span>
      </button>
    );
  });
  return (
    <nav className="chatp-mates" aria-label="Teammates">
      {phone ? <div className="chatp-chips" ref={row}>{items}{add}</div> : <>
        <header className="chatp-head"><h2>Teammates</h2>{add}</header>
        <div className="chatp-mates-list">{items}</div>
        {foot}
      </>}
      {adding && <AddTeammate page={page} onAdded={onPick} onClose={() => setAdding(false)} />}
    </nav>
  );
}
