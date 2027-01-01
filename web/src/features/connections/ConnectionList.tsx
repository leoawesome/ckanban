import { useState } from "react";
import { api, type Connection } from "../../lib/api";
import { FormError, SecretInput } from "../../components/formParts";
import { useFormDirty } from "../../components/Modal";
import { WarnIcon } from "../../components/icons";
import { timeAgo } from "../../lib/time";
import { openSignIn } from "./passConnect";
import { offeredAis, useProviders } from "../../hooks/useProviders";
import { AI_NAMES, connectionBadge, connectionHint, connectionSub, signInLabel, whoText } from "./connectionText";

/** One connection in the list (mockup a): name, status, boards, which AIs, and Sign in or Who can use it. */
export function ConnectionRow({ c, onOpen, onSignIn, signingIn }: {
  c: Connection;
  onOpen: () => void;
  onSignIn: () => void;
  signingIn: boolean;
}) {
  const [badge, tone] = connectionBadge(c);
  const hint = connectionHint(c);
  const sign = signInLabel(c);
  const theirs = offeredAis(useProviders());
  // The main action: sign in when it can't be used yet; a read-only one keeps "Sign in again" on its page.
  const signFirst = !!sign && c.status !== "connected";
  return (
    <div className="conn-card cx-row">
      <div className="conn-top">
        <div className="cx-main">
          <div className="conn-title">
            <span className="conn-name">{c.name}</span>
            <span className={`badge ${tone}`}>{badge}</span>
          </div>
          <span className="muted small">{connectionSub(c, timeAgo)}</span>
          {/* The chips read as one line to a screen reader: which AIs and whether automations may use it. */}
          <div className="cx-ais" role="img" aria-label={whoText(c, theirs)} title={whoText(c, theirs)}>
            {theirs.map((id) => <span key={id} className={`cx-ai${c.ais[id] ? "" : " off"}`}>{AI_NAMES[id]}</span>)}
            <span className={`cx-ai${c.automations ? "" : " off"}`}>Automations</span>
          </div>
          {hint && <div className="cx-hint small"><WarnIcon size={12} aria-hidden /> <span>{hint}</span></div>}
        </div>
        <div className="conn-actions">
          {signFirst && (
            <button className="btn small primary" disabled={signingIn} onClick={onSignIn}>{signingIn ? "Starting…" : sign}</button>
          )}
          <button className="btn small" onClick={onOpen} aria-label={`Manage ${c.name}`}>Manage</button>
        </div>
      </div>
    </div>
  );
}

/**
 * + Add connection: an online service the board signs in to (every AI and automation can then use it), or a key for
 * a service that takes one. New connections start on for every AI and all boards.
 */
export function AddConnectionForm({ active, onDone, onCancel }: { active: boolean; onDone: (note: string) => void; onCancel: () => void }) {
  const [kind, setKind] = useState<"signin" | "key">("signin");
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [secret, setSecret] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useFormDirty(!busy && !!(name.trim() || url.trim() || secret));

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    const input = { url: url.trim(), ...(name.trim() ? { name: name.trim() } : {}) };
    if (kind === "key") {
      try {
        const c = await api.addConnection({ ...input, secret });
        onDone(`${c.name} is connected with its key.`);
      } catch (e: any) {
        setErr(e.message);
      } finally {
        setBusy(false);
      }
      return;
    }
    // Opened in the click, before the wait, so the browser doesn't block it as a popup.
    const tab = window.open("about:blank", "_blank");
    if (tab) tab.opener = null;
    let made: Connection | null = null;
    try {
      made = await api.addConnection(input);
      openSignIn(tab, (await api.connectionSignIn(made.id)).url);
      onDone(`Approve the board in the tab that just opened. ${made.name} shows Connected when you are done.`);
    } catch (e: any) {
      tab?.close();
      if (e?.code === "no_registration") {
        if (made) await api.deleteConnection(made.id).catch(() => {});
        setKind("key");
        setErr(`${name.trim() || "This service"} can't let the board sign in by itself. Paste a key for it instead.`);
      } else setErr(e.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="mcp-add cx-add" onSubmit={submit}>
      <span className="muted small">Sign in once here. The board keeps the sign-in on this computer, and the AIs and automations you allow use it through the board.</span>
      <div className="field">
        <div className="field-label">How</div>
        <div className="segmented" role="radiogroup" aria-label="How the board connects">
          <button type="button" role="radio" aria-checked={kind === "signin"} className={kind === "signin" ? "on" : ""} onClick={() => setKind("signin")}>Sign in to an online service</button>
          <button type="button" role="radio" aria-checked={kind === "key"} className={kind === "key" ? "on" : ""} onClick={() => setKind("key")}>Paste a key</button>
        </div>
      </div>
      <label>
        Address
        <input type="url" inputMode="url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://mcp.notion.com/mcp" spellCheck={false} autoCapitalize="off" autoCorrect="off" autoFocus />
        <span className="muted small cx-help">The address the service gives for AI tools. Its help page lists it.</span>
      </label>
      <label>
        Name (optional)
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Notion (work)" />
      </label>
      {kind === "key" && (
        <label>
          Key
          <SecretInput key={String(active)} value={secret} onChange={(e) => setSecret(e.target.value)} aria-label="Key" />
        </label>
      )}
      <FormError>{err}</FormError>
      <div className="form-actions">
        <button type="button" className="btn ghost" onClick={onCancel}>Cancel</button>
        <button type="submit" className="btn primary" disabled={busy || !url.trim() || (kind === "key" && !secret.trim())}>
          {busy ? "Connecting…" : kind === "signin" ? "Sign in" : "Save key"}
        </button>
      </div>
    </form>
  );
}

/** Starts the board's sign-in for a connection in a new tab (opened in the click). Throws with a plain message. */
export async function signInConnection(c: Pick<Connection, "id">): Promise<void> {
  const tab = window.open("about:blank", "_blank");
  if (tab) tab.opener = null;
  try {
    openSignIn(tab, (await api.connectionSignIn(c.id)).url);
  } catch (e) {
    tab?.close();
    throw e;
  }
}
