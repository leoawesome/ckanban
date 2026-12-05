import { useState } from "react";
import { api } from "../../lib/api";
import { FormError } from "../../components/formParts";

/** Signed in on another device: the page ends on this computer's localhost address, which only the CLI here can take. */
export function PasteRedirect({ name }: { name: string }) {
  const [text, setText] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <details className="mcp-details conn-paste">
      <summary>Signing in on another device, like your phone?</summary>
      <form onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        setErr(null);
        try {
          await api.mcpLoginPaste(name, text.trim());
          setText("");
        } catch (e: any) {
          setErr(e.message);
        } finally {
          setBusy(false);
        }
      }}>
        <span className="muted small">After you approve, the page may end on an error about "localhost". Copy that page's address and paste it here.</span>
        <div className="conn-paste-row">
          <input type="url" inputMode="url" value={text} onChange={(e) => setText(e.target.value)} placeholder="http://localhost:…/callback?code=…" aria-label="Address the sign-in page ended on" spellCheck={false} autoComplete="off" autoCapitalize="off" autoCorrect="off" />
          <button className="btn small primary" disabled={busy || !text.trim()}>{busy ? "Sending…" : "Send"}</button>
        </div>
        <FormError>{err}</FormError>
      </form>
    </details>
  );
}

