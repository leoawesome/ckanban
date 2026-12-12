// A chat the ticket handed to another AI, in the conversation (the server's one `handoff` entry stands for it): the
// old chat folded into one row that opens it read-only, "Handed off to Codex at 14:05", then the summary that was sent
// (folded). Several hand-offs each get their own block, in order.
import { useCallback, useEffect, useState } from "react";
import { api, type SessionEntry } from "../../lib/api";
import { Modal } from "../../components/Modal";
import { usePhone } from "../../hooks/usePhone";
import { fullTime, timeAgo } from "../../lib/time";
import { AI_NAMES } from "../../lib/models";
import { earlierLabel, earlierText, handedLine, summaryTitle } from "../usage/handoffText";
import { Markdown } from "./Transcript";
import { TryItCard } from "./TryItCard";
import type { TryIt } from "../../lib/api";

/** tries: the folded chat's own "Try this" cards (they show at the end of the old chat, not loose in the main view). */
export function HandoffBlock({ slug, ticketId, entry, old, tries }: { slug: string; ticketId: string; entry: SessionEntry; old: boolean; tries?: TryIt[] }) {
  const phone = usePhone();
  const [open, setOpen] = useState(false);
  const h = entry.handoff!;
  return (
    <div className={`handoff-block${old ? " inherited" : ""}`}>
      <button type="button" className="handoff-old" onClick={() => setOpen(true)} aria-haspopup="dialog">
        <span>{earlierLabel(h.from, h.messages, phone)}</span>
        <span className="handoff-show" aria-hidden="true">{phone ? "▸" : "Show ▸"}</span>
      </button>
      <div className="handoff-div" role="separator" aria-label={handedLine(h)}>
        <span title={fullTime(h.at)}>{handedLine(h, phone)}</span>
      </div>
      {h.summary && (
        <details className="handoff-sum">
          <summary>{summaryTitle(h.to)}</summary>
          <div className="handoff-sum-body"><Markdown text={h.summary} /></div>
        </details>
      )}
      {open && <EarlierChat slug={slug} ticketId={ticketId} earlier={h.earlier} title={earlierLabel(h.from, null)} ai={AI_NAMES[h.from]} tries={tries} onClose={() => setOpen(false)} />}
    </div>
  );
}

/** The old chat, read-only, newest page first with "Show earlier messages" (GET /conversation?earlier=n). */
function EarlierChat({ slug, ticketId, earlier, title, ai, tries, onClose }: {
  slug: string; ticketId: string; earlier: number; title: string; ai: string; tries?: TryIt[]; onClose: () => void;
}) {
  const [entries, setEntries] = useState<SessionEntry[] | null>(null);
  const [start, setStart] = useState(0);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(async (before?: number) => {
    setBusy(true);
    try {
      const r = await api.conversation(slug, ticketId, before, 100, earlier);
      setEntries((cur) => (before !== undefined && cur ? [...r.entries, ...cur] : r.entries));
      setStart(r.start);
      setErr(null);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }, [slug, ticketId, earlier]);
  useEffect(() => { void load(); }, [load]);
  return (
    <Modal title={title} onClose={onClose} wide className="earlier-chat" focusDialog>
      <div className="earlier-body">
        <p className="earlier-sub muted">Read only. This chat stays here; the new AI started from a summary of it.</p>
        {err && <p className="form-error" role="alert">{err}</p>}
        {!entries && !err && <p className="muted">Loading…</p>}
        {entries && (
          <div className="earlier-log">
            {start > 0 && (
              <button type="button" className="btn small earlier-more" disabled={busy} onClick={() => void load(start)}>Show earlier messages</button>
            )}
            {entries.length === 0 && <p className="muted">No messages.</p>}
            {entries.map((e) => <EarlierEntry key={e.uuid} e={e} ai={ai} />)}
            {tries?.map((t) => <TryItCard key={`try-${t.at}`} item={t} />)}
          </div>
        )}
      </div>
    </Modal>
  );
}

function EarlierEntry({ e, ai }: { e: SessionEntry; ai: string }) {
  const when = e.at ? <time className="muted small" dateTime={e.at} title={fullTime(e.at)}>{timeAgo(e.at)}</time> : null;
  if (e.kind === "tool" || e.kind === "agent" || e.kind === "workflow") return <div className="earlier-step muted">{e.text.split("\n")[0]}</div>;
  if (e.kind === "board") return <div className="earlier-note">{e.text.split("\n")[0]}</div>;
  if (e.role === "user") {
    return (
      <div className="earlier-msg me">
        <div className="earlier-who">You {when}</div>
        <div className="earlier-bubble"><Markdown text={e.text.split("<ckanban-context")[0].trim()} /></div>
      </div>
    );
  }
  const text = earlierText(e.text);
  if (!text) return null;
  return (
    <div className="earlier-msg">
      <div className="earlier-who">{ai} {when}</div>
      <div className="earlier-bubble"><Markdown text={text} /></div>
    </div>
  );
}
