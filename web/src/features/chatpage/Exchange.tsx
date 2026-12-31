// What one teammate wrote to another and what came back (the server's `talk`): the quiet line in the other one's chat, and
// the whole of it, read only, opened from there, from the line that is still going on, or from "Asked Mira".
import { DeletedMark } from "../../components/DeletedMark";
import { useCallback, useEffect, useRef, useState } from "react";
import { Modal } from "../../components/Modal";
import { api, type ChatAsked, type ExchangeLine } from "../../lib/api";
import { sentTime } from "../../lib/time";
import { FileLinksProvider } from "../files/FileViewer";
import { Markdown } from "../chat/Transcript";
import { replyText } from "../ticket/simplifyText";
import { splitReplies } from "./chatRows";
import { MateFace } from "./TicketRows";

/** An exchange to open: its place, and the two it began between. */
export interface ExchangeAt { board: string; chat: string; names: string[] }

export const andList = (l: string[]) => (l.length < 2 ? l.join("") : `${l.slice(0, -1).join(", ")} and ${l.at(-1)}`);

const HOW: Record<ChatAsked["state"], { tone: string; words: string }> = {
  away: { tone: "working", words: "Not answered yet" },
  back: { tone: "done", words: "Answered" },
  failed: { tone: "failed", words: "Couldn't answer" },
  stopped: { tone: "", words: "Stopped" },
  gone: { tone: "", words: "Not kept any more" },
};

/** In the chat of the one who was asked: who asked what, and how it ended. It has no count and says nothing aloud. */
export function AskedRow({ e, label, onOpen }: { e: ChatAsked; label: string; onOpen: (x: ExchangeAt) => void }) {
  const how = HOW[e.state] ?? HOW.gone;
  const { text, title } = sentTime(e.ended ?? e.at);
  return (
    <div className="tk visit asked">
      <div className="visit-words">
        <span className={`tk-state ${how.tone}`}><i aria-hidden />{e.from.label} asked {label}</span>
        <span className="tk-title">{e.text}</span>
        <span className="visit-more">{how.words} · <time dateTime={e.ended ?? e.at} title={title}>{text}</time></span>
      </div>
      {e.state !== "gone" && <div className="visit-acts">
        <button type="button" className="btn ghost" aria-label={`Read it: what ${e.from.label} asked ${label}`} onClick={() => onOpen({ board: e.board, chat: e.chat, names: [e.from.label, label] })}>Read it</button>
      </div>}
    </div>
  );
}

const later = (a: ExchangeLine[], b: ExchangeLine[]) => { const end = a.at(-1)?.at ?? ""; return [...a, ...b.filter((l) => l.at > end)]; };

/** `count`: its messages while it goes on, so new ones come in. */
export function ExchangeDialog({ bot, x, count, onClose }: { bot: string; x: ExchangeAt; count?: number; onClose: () => void }) {
  const { board, chat } = x;
  const [got, setGot] = useState<{ lines: ExchangeLine[]; older: number | null; by: string; byUser: boolean } | null>(null);
  const [err, setErr] = useState<{ text: string; before?: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const load = useCallback(async (before?: number) => {
    setBusy(true);
    try {
      const r = await api.exchange(bot, board, chat, before);
      setGot((was) => (!was ? { lines: r.entries, older: r.older, by: r.by, byUser: r.byUser }
        : before !== undefined ? { ...was, lines: [...r.entries, ...was.lines], older: r.older }
        // More came than one read holds: it starts anew, or lines between would be missing.
        : r.entries[0] && r.entries[0].at > (was.lines.at(-1)?.at ?? "") ? { ...was, lines: r.entries, older: r.older }
        : { ...was, lines: later(was.lines, r.entries) }));
      setErr(null);
    } catch (e) {
      setErr({ text: (e as Error).message, before });
    } finally {
      setBusy(false);
    }
  }, [bot, board, chat]);
  useEffect(() => { void load(); }, [load, count]);
  const names = [...new Set([...x.names, ...(got?.lines ?? []).flatMap((l) => [l.fromName, l.toName])])];
  return (
    <Modal title={andList(names)} onClose={onClose} wide className="earlier-chat" focusDialog>
      <FileLinksProvider slug={board} ticketId={chat} panel={box}>
        <div className="earlier-body">
          <p className="earlier-sub muted">Read only.{got && ` ${got.by} ${got.byUser ? "sent this because you asked." : "started this without being asked."}`}</p>
          {err && <p className="form-error" role="alert">{err.text} <button type="button" className="btn small" disabled={busy} onClick={() => void load(err.before)}>Retry</button></p>}
          {!got && !err && <p className="muted" role="status">Loading…</p>}
          {got && (
            <div className="earlier-log">
              {got.older !== null && <button type="button" className="btn small earlier-more" disabled={busy} onClick={() => void load(got.older!)}>Show earlier messages</button>}
              {got.lines.map((l) => <Line key={`${l.at}-${l.from}-${l.what}`} l={l} />)}
            </div>
          )}
        </div>
      </FileLinksProvider>
      <div ref={box} className="earlier-file" />
    </Modal>
  );
}

function Line({ l }: { l: ExchangeLine }) {
  const { text, title } = sentTime(l.at);
  const time = <time dateTime={l.at} title={title}>{text}</time>;
  if (l.what !== "said") return <div className="earlier-note">{l.what === "stopped" ? `Stopped before ${l.fromName} answered` : `${l.fromName} couldn't answer${l.text ? `: ${l.text}` : ""}`} · {time}</div>;
  return (
    <div className="exchange-line">
      <MateFace who={l.from} size={24} />
      <div>
        <div className="exchange-who"><b>{l.fromName}<DeletedMark who={l.from} /> to {l.toName}</b> {time}</div>
        <Markdown text={replyText(splitReplies(l.text).text)} />
      </div>
    </div>
  );
}
