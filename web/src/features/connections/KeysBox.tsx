import { useDeskName } from "../ticket/DeskName";
import { useState } from "react";
import { api, safeHref, type KeysAsk } from "../../lib/api";
import { machine } from "../../lib/host";
import { BoxDone } from "./BoxDone";

/**
 * Claude asked for keys (ask_keys): one password field per key, Save keys and "I'll do it myself". Save sends the
 * values to the board only (it keeps them on this Mac for this board, and the ticket's runs get them as environment
 * variables); Claude gets a message with the names saved, never the values. The typed values live only in this
 * component's state: never in the browser's storage, the chat or a draft.
 */
export function KeysBox({ slug, ticketId, chatId, uuid, ask, answered, old, onError }: {
  slug: string;
  /** Where the box is: a ticket's chat, or (chatId) a quick chat. One of the two. */
  ticketId?: string;
  chatId?: string;
  uuid: string;
  ask: KeysAsk;
  /** The ticket's (or quick chat's) keyCards entry for this box, once answered. */
  answered?: { saved: string[]; self?: boolean; at?: string };
  /** An unanswered box a newer key box replaced: shown closed (later chat messages alone keep it open). */
  old?: boolean;
  onError: (m: string) => void;
}) {
  const { Who } = useDeskName();
  const [values, setValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<"save" | "self" | null>(null);
  const names = ask.keys.map((k) => `$${k.envName}`);
  const filled = ask.keys.filter((k) => values[k.envName]?.trim());

  if (answered) {
    const n = answered.saved.length;
    return answered.self || !n
      ? <BoxDone ok verb="Answered" at={answered.at}>✓ You'll add it yourself. {Who} is carrying on without it.</BoxDone>
      : <BoxDone ok verb="Saved" at={answered.at}>✓ {answered.saved.join(", ")} saved on this {machine()}. {Who} is carrying on.</BoxDone>;
  }
  if (old) {
    return <div className="keys-box done"><span className="muted small">🔒 {Who} asked for {names.join(", ")} here; the newer key box below replaces this one.</span></div>;
  }

  const send = async (kind: "save" | "self") => {
    setBusy(kind);
    try {
      const answer = kind === "self" ? { self: true as const } : { keys: Object.fromEntries(filled.map((k) => [k.envName, values[k.envName]])) };
      await (chatId ? api.answerChatKeyCard(slug, chatId, uuid, answer) : api.answerKeyCard(slug, ticketId!, uuid, answer));
      setValues({});
    } catch (e: any) {
      onError(e.message);
    } finally {
      setBusy(null);
    }
  };

  return (
    <form className="keys-box" onSubmit={(e) => { e.preventDefault(); if (filled.length && !busy) void send("save"); }} autoComplete="off">
      <div className="keys-title">🔒 Keys for this {chatId ? "board" : "ticket"}</div>
      <div className="keys-sub">
        Saved on this {machine()} only. {Who} gets {names.length === 1 ? "it" : "them"} as {names.join(" and ")}, not as text.
        {ask.replace && ` This replaces the ${names.length === 1 ? "key" : "keys"} already saved for this board.`}
        {ask.reason && <> For: {ask.reason}</>}
      </div>
      {ask.keys.map((k) => {
        const href = k.createUrl ? safeHref(k.createUrl) : null;
        return (
          <label key={k.envName} className="keys-field">
            <span className="keys-label">
              {k.label}
              {(k.help || href) && (
                <span className="keys-help">
                  {k.help}{k.help && href ? " · " : ""}
                  {href && <a href={href} target="_blank" rel="noopener noreferrer">create one</a>}
                </span>
              )}
            </span>
            <input type="password" value={values[k.envName] ?? ""} placeholder={k.envName} aria-label={k.label} autoComplete="off" spellCheck={false}
              data-1p-ignore data-lpignore="true" disabled={!!busy}
              onChange={(e) => setValues((v) => ({ ...v, [k.envName]: e.target.value }))} />
          </label>
        );
      })}
      <div className="keys-actions">
        <button className="btn primary" disabled={!!busy || !filled.length}>{busy === "save" ? "Saving…" : ask.keys.length === 1 ? "Save key" : "Save keys"}</button>
        <button type="button" className="btn ghost" disabled={!!busy} onClick={() => void send("self")}>I'll do it myself</button>
      </div>
    </form>
  );
}
