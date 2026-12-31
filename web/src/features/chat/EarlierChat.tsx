// The chat of whoever sat at the desk before, read only: newest page first with "Show earlier messages", the summary the
// next one started from on top, and that chat's own "Try this" cards at its end. Opened from its line in the chat
// (DeskEvents.tsx).
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { api, type SessionEntry } from "../../lib/api";
import { DeletedMark } from "../../components/DeletedMark";
import { Modal } from "../../components/Modal";
import { fullTime, timeAgo } from "../../lib/time";
import { earlierText } from "../usage/handoffText";
import { Markdown } from "./Transcript";
import { FileLinksProvider } from "../files/FileViewer";
import { shownAnswers } from "../ticket/questionForms";

/** The old chat, read-only, newest page first with "Show earlier messages" (GET /conversation?earlier=n). */
export function EarlierChat({ slug, ticketId, earlier = 0, visit, title, summary, undone, author, by, tries, onClose }: {
  slug: string; ticketId: string; earlier?: number;
  /** `ticketId` is the chat of a teammate's visit from the Chat page. */
  visit?: boolean; title: string; summary?: string; undone?: boolean; 
  /** Who wrote its replies, as shown, and the teammate's id. */
  author?: string | null; by?: string | null; tries?: ReactNode[]; onClose: () => void;
}) {
  const [entries, setEntries] = useState<SessionEntry[] | null>(null);
  const [start, setStart] = useState(0);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // A file opened from here shows over this dialog, not under it in the ticket.
  const box = useRef<HTMLDivElement>(null);
  const load = useCallback(async (before?: number) => {
    setBusy(true);
    try {
      const r = await (visit ? api.chatConversation(slug, ticketId, before) : api.conversation(slug, ticketId, before, 100, earlier));
      setEntries((cur) => (before !== undefined && cur ? [...r.entries, ...cur] : r.entries));
      setStart(r.start);
      setErr(null);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }, [slug, ticketId, earlier, visit]);
  useEffect(() => { void load(); }, [load]);
  return (
    <Modal title={title} onClose={onClose} wide className="earlier-chat" focusDialog>
      <FileLinksProvider slug={slug} ticketId={ticketId} panel={box}>
      <div className="earlier-body">
        <p className="earlier-sub muted">{visit ? "Read only. Write to the teammate in its chat." : undone ? "Read only. This turn was undone, so it isn't part of the chat any more." : "Read only. A summary of this chat was saved for the next teammate."}</p>
        {summary && (
          <details className="earlier-sum">
            <summary>Chat summary</summary>
            <div className="earlier-sum-body"><Markdown text={summary} /></div>
          </details>
        )}
        {err && <p className="form-error" role="alert">{err}</p>}
        {!entries && !err && <p className="muted">Loading…</p>}
        {entries && (
          <div className="earlier-log">
            {start > 0 && (
              <button type="button" className="btn small earlier-more" disabled={busy} onClick={() => void load(start)}>Show earlier messages</button>
            )}
            {entries.length === 0 && <p className="muted">No messages.</p>}
            {entries.map((e) => <EarlierEntry key={e.uuid} e={e} author={author} by={by} visit={visit} />)}
            {tries}
          </div>
        )}
      </div>
      </FileLinksProvider>
      <div ref={box} className="earlier-file" />
    </Modal>
  );
}

function EarlierEntry({ e, author, by, visit }: { e: SessionEntry; author?: string | null; by?: string | null; visit?: boolean }) {
  const when = e.at ? <time className="muted small" dateTime={e.at} title={fullTime(e.at)}>{timeAgo(e.at)}</time> : null;
  if (e.kind === "tool" || e.kind === "agent" || e.kind === "workflow") return <div className="earlier-step muted">{e.text.split("\n")[0]}</div>;
  if (e.kind === "board") return <div className="earlier-note">{e.text.split("\n")[0]}</div>;
  if (e.role === "user") {
    // On a visit nobody but the teammate itself says what to do.
    if (visit) return <div className="earlier-note">{e.text.split("<ckanban-context")[0].trim()}</div>;
    return (
      <div className="earlier-msg me">
        <div className="earlier-who">You {when}</div>
        <div className="earlier-bubble"><Markdown text={shownAnswers(e.text.split("<ckanban-context")[0].trim())} /></div>
      </div>
    );
  }
  const text = earlierText(e.text);
  if (!text) return null;
  return (
    <div className="earlier-msg">
      <div className="earlier-who">{author ?? "Reply"}<DeletedMark who={by} /> {when}</div>
      <div className="earlier-bubble"><Markdown text={text} /></div>
    </div>
  );
}
