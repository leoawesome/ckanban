import { useCallback, useEffect, useRef, useState } from "react";
import { api, onReconnect, safeHref, subscribe, type AlwaysOk, type SentMessage } from "../../lib/api";
import { sentTime } from "../../lib/time";
import { Modal } from "../../components/Modal";
import { EmptyState, FormError, LoadState } from "../../components/formParts";
import { SendIcon } from "../../components/icons";

const VIA: Record<string, string> = {
  ticket: "you pressed Send", phone: "you tapped Send on your phone", alert: "you tapped Send on the alert", always: "always OK", none: "without your Send on its card",
};
const how = (m: SentMessage) => (m.edited && m.via !== "always" ? "you edited it, then sent" : VIA[m.via ?? "none"] ?? VIA.none);
const words = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Menu > Sent messages: what goes out without asking (each with Remove), and the messages teammates sent on every
 * board, newest first, a page at a time.
 */
export function SentMessagesDialog({ onClose, onOpenTicket, onOpenChat }: { onClose: () => void; onOpenTicket: (board: string, id: string) => void; onOpenChat: (bot: string) => void }) {
  const [rules, setRules] = useState<AlwaysOk[] | null>(null);
  const [rows, setRows] = useState<SentMessage[] | null>(null);
  const [before, setBefore] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const turn = useRef(0);

  const load = useCallback(async () => {
    const mine = ++turn.current;
    setError(null);
    try {
      const [ok, sent] = await Promise.all([api.alwaysOk(), api.sentMessages()]);
      if (turn.current !== mine) return;
      setRules(ok);
      // Older pages that are open stay: a new message only adds on top.
      setRows((old) => {
        const last = sent.rows.at(-1);
        const at = last && old ? old.findIndex((r) => r.id === last.id && r.at === last.at) : -1;
        if (!old || at < 0) {
          setBefore(sent.before);
          return sent.rows;
        }
        return [...sent.rows, ...old.slice(at + 1)];
      });
    } catch (e) {
      if (turn.current === mine) setError(words(e));
    }
  }, []);
  useEffect(() => {
    void load();
    const off = [subscribe((e) => { if (e.type === "sent-messages.updated") void load(); }), onReconnect(() => void load())];
    return () => off.forEach((f) => f());
  }, [load]);

  const more = async () => {
    if (busy || before === null) return;
    setBusy("more");
    setProblem(null);
    try {
      const older = await api.sentMessages(before);
      setRows((old) => [...(old ?? []), ...older.rows]);
      setBefore(older.before);
    } catch (e) {
      setProblem(words(e));
    } finally {
      setBusy(null);
    }
  };
  const remove = async (rule: AlwaysOk) => {
    if (busy) return;
    setBusy(rule.id);
    setProblem(null);
    try {
      await api.removeAlwaysOk(rule.id);
      setRules((l) => l?.filter((r) => r.id !== rule.id) ?? null);
    } catch (e) {
      setProblem(words(e));
      void load();
    } finally {
      setBusy(null);
    }
  };

  return (
    <Modal title="Sent messages" onClose={onClose} wide className="sent-modal">
      {!rows || !rules ? <LoadState error={error} onRetry={() => void load()} /> : (
        <div className="sent-body">
          <FormError>{problem ?? error}</FormError>
          <h3 id="sent-ok">Always OK</h3>
          {rules.length === 0 ? <div className="send-meta">Nothing goes out without asking you.</div> : (
            <ul className="sent-list" aria-labelledby="sent-ok">
              {rules.map((r) => (
                <li key={r.id} className="sent-row">
                  <div className="sent-main">
                    <b>Status replies</b>
                    <span className="send-meta">{[r.where, r.place || r.to].filter(Boolean).join(", ")} · {r.used ? `used ${r.used} ${r.used === 1 ? "time" : "times"}` : "not used yet"}</span>
                  </div>
                  <button type="button" className="btn" disabled={busy === r.id} aria-label={`Remove: status replies, ${r.place || r.to}`} onClick={() => void remove(r)}>{busy === r.id ? "Removing…" : "Remove"}</button>
                </li>
              ))}
            </ul>
          )}
          <h3 id="sent-rows">Sent</h3>
          {rows.length === 0 ? (
            <EmptyState icon={<SendIcon size={20} />} title="No messages yet">When a teammate sends a message you approved, it shows here with who got it and when.</EmptyState>
          ) : (
            <ul className="sent-list" aria-labelledby="sent-rows">
              {rows.map((m) => <Row key={`${m.id}-${m.at}`} m={m} onOpenTicket={onOpenTicket} onOpenChat={onOpenChat} />)}
            </ul>
          )}
          {before !== null && <button type="button" className="btn ghost sent-more" disabled={busy === "more"} onClick={() => void more()}>{busy === "more" ? "Loading…" : "Show more"}</button>}
        </div>
      )}
    </Modal>
  );
}

function Row({ m, onOpenTicket, onOpenChat }: { m: SentMessage; onOpenTicket: (board: string, id: string) => void; onOpenChat: (bot: string) => void }) {
  const [open, setOpen] = useState(false);
  const at = sentTime(m.at);
  // Folded at 3 lines (.sent-text); a rough measure is enough to offer the rest.
  const long = m.text.length > 180 || m.text.split("\n").length > 3;
  return (
    <li className="sent-row">
      <div className="sent-main">
        <div className="sent-top"><b>{m.to}</b><span className="send-meta" title={at.title}>{at.text}</span></div>
        <div className={`sent-text${open ? " open" : ""}`}>{m.text}</div>
        <span className="send-meta">{[m.place ? `${m.where}, ${m.place}` : m.where, how(m)].join(" · ")}{m.files?.length ? ` · ${m.files.length === 1 ? "1 file" : `${m.files.length} files`}` : ""}</span>
        {m.approvedText && <div className="send-note warn">This is not the text you approved: <q>{m.approvedText}</q></div>}
        <div className="sent-foot">
          {long && <button type="button" className="link-btn" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "Show less" : "Show all"}</button>}
          {safeHref(m.link) && <a className="send-link" href={safeHref(m.link)} target="_blank" rel="noreferrer">Open the chat</a>}
          {m.ticketId ? <button type="button" className="link-btn" title={m.title} onClick={() => onOpenTicket(m.board, m.ticketId!)}>Open the ticket</button>
            : m.bot && <button type="button" className="link-btn" onClick={() => onOpenChat(m.bot!)}>Open {m.title}</button>}
        </div>
      </div>
    </li>
  );
}
