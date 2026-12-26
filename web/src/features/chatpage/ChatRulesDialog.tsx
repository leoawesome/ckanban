import { useCallback, useEffect, useRef, useState } from "react";
import { FormError, LoadState, SaveButton } from "../../components/formParts";
import { Modal, ModalCancel, useFormDirty } from "../../components/Modal";
import { toast } from "../../components/toast";
import { api, type ChatRules, type PageChat } from "../../lib/api";

/** What the user told a teammate to keep for this page ("website work goes to Codex"), to read and change, with Undo. */
export function ChatRulesDialog({ chat, onClose }: { chat: PageChat; onClose: () => void }) {
  return (
    <Modal title={`What ${chat.label} keeps in mind`} subtitle="From this chat, for every board" onClose={onClose}>
      <Rules chat={chat} onClose={onClose} />
    </Modal>
  );
}

function Rules({ chat, onClose }: { chat: PageChat; onClose: () => void }) {
  const [rules, setRules] = useState<ChatRules | null>(null);
  const [text, setText] = useState("");
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<"save" | "undo" | null>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const load = useCallback(() => {
    setLoadError(null);
    api.pageRules(chat.bot).then((r) => { setRules(r); setText(r.text); }, (e: Error) => setLoadError(e.message));
  }, [chat.bot]);
  useEffect(load, [load]);
  const dirty = !!rules && text !== rules.text;
  useFormDirty(dirty);
  if (!rules) return <LoadState error={loadError} onRetry={load} />;
  const run = async (what: "save" | "undo", ask: () => Promise<ChatRules>) => {
    if (busy) return;
    setBusy(what);
    setError(null);
    try {
      const r = await ask();
      setRules(r);
      setText(r.text);
      if (what === "save") {
        toast("Saved.", { tone: "ok" });
        onClose();
      } else box.current?.focus();
    } catch (e) {
      const { status, message } = e as Error & { status?: number };
      // The teammate saved something meanwhile: the words typed here stay, over the new revision.
      if (status === 409) {
        const now = await api.pageRules(chat.bot).catch(() => null);
        if (now) {
          setRules(now);
          if (what === "undo") setText(now.text);
        }
        setError(`${chat.label} changed this meanwhile. ${what === "save" ? `It now says: "${now?.text.trim().slice(0, 300) || "nothing"}". Save again to keep yours.` : "Look at it again."}`);
      } else setError(message);
    } finally {
      setBusy(null);
    }
  };
  return (
    <form className="form" onSubmit={(e) => { e.preventDefault(); if (dirty) void run("save", () => api.savePageRules(chat.bot, rules.revision, text)); }}>
      <label className="field">
        <span className="sr-only">What {chat.label} keeps in mind</span>
        <textarea ref={box} rows={8} value={text} data-saved={rules.text} disabled={!!busy} onChange={(e) => setText(e.target.value)}
          placeholder={'For example: "Website work goes to Codex. Ask me before anything that costs money."'} />
      </label>
      <p className="muted small">You can also just tell {chat.label} in the chat, and it changes this by itself.</p>
      <FormError>{error}</FormError>
      <div className="form-actions">
        {rules.undo !== null && !dirty && <button type="button" className="btn ghost" disabled={!!busy} onClick={() => void run("undo", () => api.undoPageRules(chat.bot, rules.revision, rules.undo!))}>Undo last change</button>}
        <ModalCancel />
        <SaveButton busy={busy === "save"} disabled={!dirty || !!busy}>Save</SaveButton>
      </div>
    </form>
  );
}
