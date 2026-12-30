import { useEffect, useRef, useState } from "react";
import { Modal } from "../../components/Modal";
import { api, type ChatSearchHit, type PageChat } from "../../lib/api";
import { fullTime, plainPreview, sentTime } from "../../lib/time";
import { oneLine } from "./chatRows";

const WHO: Record<ChatSearchHit["kind"], (label: string) => string> = {
  user: () => "You", reply: (label) => label, news: () => "News", reminder: () => "Reminder", asked: () => "A teammate's question", fresh: () => "Fresh start",
};

/** Finds a message in this chat, however old. The newest hits come first, a part of the chat at a time. */
export function ChatSearch({ chat, onPick, onClose }: { chat: PageChat; onPick: (hit: ChatSearchHit) => void; onClose: () => void }) {
  const [q, setQ] = useState("");
  const [got, setGot] = useState<{ q: string; hits: ChatSearchHit[]; next: string | null } | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const words = q.trim();
  const asked = useRef(0); // the newest question: an answer to an older one is dropped

  /** The next part with a hit in it. A part without one still says where to go on, so the search goes on by itself. */
  async function look(from?: string) {
    const mine = ++asked.current;
    setError("");
    setBusy(true);
    try {
      let r = await api.searchPageChat(chat.bot, words, from);
      while (!r.hits.length && r.next && asked.current === mine) r = await api.searchPageChat(chat.bot, words, r.next);
      if (asked.current !== mine) return;
      setGot((was) => ({ q: words, hits: from && was ? [...was.hits, ...r.hits] : r.hits, next: r.next }));
    } catch (e) {
      if (asked.current === mine) setError((e as Error).message);
    } finally {
      if (asked.current === mine) setBusy(false);
    }
  }

  useEffect(() => {
    setError("");
    setGot(null);
    setBusy(false);
    const timer = words ? setTimeout(() => void look(), 250) : undefined;
    return () => { asked.current++; clearTimeout(timer); };
  }, [words, chat.bot]);

  return (
    <Modal title="Search older messages" subtitle={`Your chat with ${chat.label}`} onClose={onClose} className="qc-sheet">
      <div className="qc-sheet-body">
        <input type="search" placeholder="A word or a sentence" aria-label="Search older messages" value={q} autoFocus onChange={(e) => setQ(e.target.value)} />
        {words && got?.hits.map((h) => (
          <button key={h.uuid} type="button" className="qc-row" onClick={() => onPick(h)}>
            <span className="qc-row-title"><span className="qc-row-name">{h.kind === "reply" ? oneLine(h.text) : plainPreview(h.text)}</span></span>
            <span className="qc-row-meta"><span>{WHO[h.kind](chat.label)}</span><time dateTime={h.at} title={fullTime(h.at)}>{sentTime(h.at).text}</time></span>
          </button>
        ))}
        {error ? <p role="alert">{error} <button type="button" className="btn" onClick={() => void look(got?.next ?? undefined)}>Retry</button></p>
          : words && (busy || !got) ? <p role="status">Searching…</p>
          : got && !got.hits.length ? <p role="status">Nothing found for “{got.q}”.</p>
          : got?.next && <button type="button" className="btn" onClick={() => void look(got.next!)}>Older results</button>}
      </div>
    </Modal>
  );
}
