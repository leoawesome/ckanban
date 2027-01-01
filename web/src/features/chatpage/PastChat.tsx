import { useEffect, useLayoutEffect, useMemo, useRef } from "react";
import type { ChatEntry, ChatSearchHit, PageChat, PageTicket } from "../../lib/api";
import { ChatEntries } from "./ChatEntries";
import { chatRows } from "./chatRows";
import { usePageChat } from "./usePageChat";
import type { TicketToOpen } from "./place";

/** The chat where a search found something: that message with up to 20 newer ones below it, older ones above it, and the way back to the newest. */
export function PastChat({ chat, home, hit, newer, current, onOpenTicket, onAsks, onChange, onNewest }: {
  chat: PageChat;
  home: string;
  hit: ChatSearchHit;
  /** The newest entries, as the live chat has them: a ticket they name has its state there. */
  newer: ChatEntry[];
  current: string | null;
  onOpenTicket: (t: TicketToOpen) => void;
  onAsks: (bot: string, t: TicketToOpen) => void;
  onChange: () => void;
  onNewest: () => void;
}) {
  const { view, failed, older, reload, loadOlder } = usePageChat(chat.bot, home, hit.before);
  const rows = useMemo(() => chatRows(view?.entries ?? []), [view?.entries]);
  const later = useMemo(() => {
    const here = new Set(view?.entries.map((e) => e.uuid));
    return new Set(chatRows(newer.filter((e) => !here.has(e.uuid))).flatMap((r) => r.tickets.map((t) => t.key)));
  }, [newer, view?.entries]);
  const scroller = useRef<HTMLDivElement>(null);
  const stood = useRef({ first: "", height: 0, top: 0 });
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el || !rows.length) return;
    const { first, height, top } = stood.current;
    if (!first) el.querySelector(".chatp-hit")?.scrollIntoView({ block: "center" });
    else if (first !== rows[0].uuid) el.scrollTop = el.scrollHeight - height + top;
    stood.current = { first: rows[0].uuid, height: el.scrollHeight, top: el.scrollTop };
  }, [rows]);
  // The message has the keyboard, so a screen reader starts there.
  const found = !!rows.length;
  useEffect(() => {
    const el = found ? scroller.current?.querySelector<HTMLElement>(".chatp-hit") : null;
    if (!el) return;
    el.tabIndex = -1;
    el.focus({ preventScroll: true });
  }, [found]);
  return (
    <div className="chat ticket-chat">
      <div className="chat-log" ref={scroller} role="log" aria-live="off" aria-label={`Older messages with ${chat.label}`} tabIndex={0}
        onScroll={(e) => {
          const el = e.currentTarget;
          stood.current.height = el.scrollHeight;
          stood.current.top = el.scrollTop;
          if (el.scrollTop < 240 && older === "idle") loadOlder();
        }}>
        {!view && !failed && <div className="muted" role="status"><span className="spinner" /> Loading the message…</div>}
        {failed && <p role="alert">Couldn't load the message. <button type="button" className="btn small" onClick={() => void reload()}>Retry</button></p>}
        {older === "failed" && <div className="load-earlier" role="status"><span className="small">Couldn't load older messages. </span><button type="button" className="btn ghost small" onClick={loadOlder}>Retry</button></div>}
        <ChatEntries rows={rows} home={home} onPressed={() => void reload()} tickets={view?.tickets ?? {}} current={current} later={later} hit={hit.uuid} who={chat} onOpenTicket={onOpenTicket} onAsks={onAsks} onChange={onChange} />
      </div>
      <div className="chatp-past">
        <span>You're looking at older messages.</span>
        <button type="button" className="btn primary" onClick={onNewest}>Back to the newest</button>
      </div>
    </div>
  );
}
