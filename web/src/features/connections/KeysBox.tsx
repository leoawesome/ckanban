import { useDeskName } from "../ticket/DeskName";
import { useState } from "react";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { api, safeHref, type KeyCard, type KeysAsk } from "../../lib/api";
import { machine } from "../../lib/host";
import { BoxDone } from "./BoxDone";

/** One password field per key. The values stay in the state of the box around it. */
export function KeyFields({ keys, values, onChange, disabled }: { keys: KeysAsk["keys"]; values: Record<string, string>; onChange: (name: string, value: string) => void; disabled: boolean }) {
  return <>{keys.map((k) => {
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
          data-1p-ignore data-lpignore="true" disabled={disabled}
          onChange={(e) => onChange(k.envName, e.target.value)} />
      </label>
    );
  })}</>;
}

/** A box a colleague filled in on the shared ticket: who, which keys, and a way to take them out again. */
function AddedKeys({ slug, ticketId, uuid, card, Who }: { slug: string; ticketId: string; uuid: string; card: KeyCard; Who: string }) {
  const [asks, setAsks] = useState(false);
  const names = card.saved.join(", "), one = card.saved.length === 1;
  const by = card.by!.name;
  if (card.removed) {
    const kept = card.kept ?? [];
    return (
      <BoxDone ok={false} verb="Removed" at={kept.length < card.saved.length ? card.removed : undefined}>
        {by} added {names}.{kept.length > 0 && ` ${kept.join(", ")} stayed: ${kept.length === 1 ? "it was" : "they were"} changed since.`}
      </BoxDone>
    );
  }
  const it = one ? "this key" : "these keys";
  return (<>
    <BoxDone ok verb="Saved" at={card.at} action={<button type="button" className="btn" onClick={() => setAsks(true)}>Remove {it}</button>}>
      ✓ {by} added {names}. {one ? "It is" : "They are"} saved on this {machine()} and {Who} is carrying on.
    </BoxDone>
    {asks && (
      <ConfirmDialog title={`Remove ${it}?`} confirmLabel="Remove" busyLabel="Removing…" onCancel={() => setAsks(false)}
        onConfirm={async () => {
          try {
            await api.removeKeyCard(slug, ticketId, uuid);
          } catch (e: any) {
            // Removed meanwhile, on another page: what the user wanted.
            if (e?.status !== 409) throw e;
          }
          setAsks(false);
        }}>
        <p>{Who} may be using {names} now. Work that needs {one ? "it" : "them"} stops until {one ? "a new key is" : "new keys are"} added.</p>
      </ConfirmDialog>
    )}
  </>);
}

/**
 * Claude asked for keys (ask_keys): one password field per key, Save keys and "I'll do it myself". Save sends the
 * values to the board only (it keeps them on this Mac for this board, and the ticket's runs get them as environment
 * variables); Claude gets a message with the names saved, never the values. The typed values live only in this
 * component's state: never in the browser's storage, the chat or a draft.
 */
export function KeysBox({ slug, ticketId, chatId, boardName, onAnswer, uuid, ask, answered, old, onError }: {
  slug: string;
  /** Where the box is: a ticket's chat, or (chatId) a quick chat. One of the two. */
  ticketId?: string;
  chatId?: string;
  /** In a teammate's chat, which is for every board: whose keys these are, and where the answer goes. */
  boardName?: string;
  onAnswer?: (answer: { keys: Record<string, string> } | { self: true }) => Promise<unknown>;
  uuid: string;
  ask: KeysAsk;
  /** The ticket's (or quick chat's) keyCards entry for this box, once answered. */
  answered?: Omit<KeyCard, "at"> & { at?: string };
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
    if (answered.by && n && ticketId) return <AddedKeys slug={slug} ticketId={ticketId} uuid={uuid} card={{ ...answered, at: answered.at ?? "" }} Who={Who} />;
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
      await (onAnswer ? onAnswer(answer) : chatId ? api.answerChatKeyCard(slug, chatId, uuid, answer) : api.answerKeyCard(slug, ticketId!, uuid, answer));
      setValues({});
    } catch (e: any) {
      onError(e.message);
    } finally {
      setBusy(null);
    }
  };

  return (
    <form className="keys-box" onSubmit={(e) => { e.preventDefault(); if (filled.length && !busy) void send("save"); }} autoComplete="off">
      <div className="keys-title">🔒 Keys for {boardName ?? `this ${chatId ? "board" : "ticket"}`}</div>
      <div className="keys-sub">
        {boardName ? `Saved on this ${machine()} only. ${Who} never sees ${names.length === 1 ? "the key" : "the keys"} in the chat.`
          : <>Saved on this {machine()} only. {Who} gets {names.length === 1 ? "it" : "them"} as {names.join(" and ")}, not as text.</>}
        {ask.replace && ` This replaces the ${names.length === 1 ? "key" : "keys"} already saved for this board.`}
        {ask.reason && <> For: {ask.reason}</>}
      </div>
      <KeyFields keys={ask.keys} values={values} disabled={!!busy} onChange={(name, value) => setValues((v) => ({ ...v, [name]: value }))} />
      <div className="keys-actions">
        <button className="btn primary" disabled={!!busy || !filled.length}>{busy === "save" ? "Saving…" : ask.keys.length === 1 ? "Save key" : "Save keys"}</button>
        <button type="button" className="btn ghost" disabled={!!busy} onClick={() => void send("self")}>I'll do it myself</button>
      </div>
    </form>
  );
}
