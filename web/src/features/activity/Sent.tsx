import { useCallback, useEffect, useRef, useState } from "react";
import { api, onReconnect, safeHref, subscribe, type AlwaysOk, type SentMessage } from "../../lib/api";
import type { HistoryList } from "./history";
import { FormError, LoadState } from "../../components/formParts";

// Slack's saved text may identify a person only by id. Never infer a name from the recipient.
export function messageText(where: string, text: string) {
  if (where.toLowerCase() !== "slack") return text;
  return text.replace(/<(@[UW][A-Z0-9]+|!subteam\^S[A-Z0-9]+|#C[A-Z0-9]+|https:\/\/[^\s<>|]+)(?:\|([^<>|]+))?>|<!(here|channel|everyone)>/g,
    (_, code: string, label: string | undefined, audience: string | undefined) => {
      if (audience) return "@" + audience;
      if (code.startsWith("https:")) return label || code;
      if (code.startsWith("#")) return "#" + (label || "a channel");
      return "@" + (label?.replace(/^@/, "") || (code.startsWith("!") ? "a group" : "someone"));
    });
}

const VIA: Record<string, string> = {
  ticket: "you pressed Send", phone: "you tapped Send on your phone", alert: "you tapped Send on the alert", always: "always OK", none: "without your Send on its card",
};
const how = (m: SentMessage) => (m.edited && m.via !== "always" ? "you edited it, then sent" : VIA[m.via ?? "none"] ?? VIA.none);
const words = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function Rules({ list }: { list: HistoryList }) {
  const [rules, setRules] = useState(list.rules);
  const [error, setError] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const turn = useRef(0);

  const load = useCallback(async () => {
    const mine = ++turn.current;
    setError(null);
    try {
      const ok = await api.alwaysOk();
      if (turn.current === mine) setRules(list.rules = ok);
    } catch (e) {
      if (turn.current === mine) setError(words(e));
    }
  }, [list]);
  useEffect(() => {
    void load();
    const off = [subscribe((e) => { if (e.type === "sent-messages.updated") void load(); }), onReconnect(() => void load())];
    return () => off.forEach((f) => f());
  }, [load]);

  const remove = async (rule: AlwaysOk) => {
    if (busy) return;
    setBusy(rule.id);
    setProblem(null);
    try {
      await api.removeAlwaysOk(rule.id);
      turn.current++;
      setRules(list.rules = list.rules?.filter((r) => r.id !== rule.id) ?? null);
    } catch (e) {
      setProblem(words(e));
      void load();
    } finally {
      setBusy(null);
    }
  };

  return (
    <>
      <h2 id="sent-ok">Goes out without asking you</h2>
      <FormError>{problem}</FormError>
      {error || !rules ? <LoadState error={error} onRetry={load} /> : (
        <div className="activity-box">
          {rules.length === 0 ? <div className="sent-row send-meta">Nothing goes out without asking you.</div> : (
            <ul className="sent-list" aria-labelledby="sent-ok">
              {rules.map((r) => (
                <li key={r.id} className="sent-row">
                  <div className="sent-main">
                    <b>Status replies</b>
                    <span className="send-meta">{[r.where, r.place || r.to].filter(Boolean).join(", ")} · {r.used ? `used ${r.used} ${r.used === 1 ? "time" : "times"}` : "not used yet"}</span>
                  </div>
                  <button type="button" className="btn" disabled={!!busy} aria-label={`Remove: status replies, ${r.place || r.to}`} onClick={() => void remove(r)}>{busy === r.id ? "Removing…" : "Remove"}</button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </>
  );
}

export function MessageDetails({ m, onOpenTicket, onOpenChat }: { m: SentMessage; onOpenTicket: (board: string, id: string) => void; onOpenChat: (bot: string) => void }) {
  return (
    <div className="sent-main">
      <b>{m.title}</b>
        <span className="send-meta">{[m.place ? `${m.where}, ${m.place}` : m.where, how(m)].join(" · ")}{m.files?.length ? ` · ${m.files.length === 1 ? "1 file" : `${m.files.length} files`}` : ""}</span>
        {m.approvedText && <div className="send-note warn">This is not the text you approved: <q>{messageText(m.where, m.approvedText)}</q></div>}
        <div className="sent-foot">
          {safeHref(m.link) && <a className="send-link" href={safeHref(m.link)} target="_blank" rel="noreferrer">Open the chat</a>}
          {m.ticketId ? <button type="button" className="link-btn" title={m.title} onClick={() => onOpenTicket(m.board, m.ticketId!)}>Open the ticket</button>
            : m.bot && <button type="button" className="link-btn" onClick={() => onOpenChat(m.bot!)}>Open {m.title}</button>}
        </div>
    </div>
  );
}
