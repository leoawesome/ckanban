// The way to one AI that can't run yet: install it, then sign in. Claude signs in right here when it is installed (the
// board opens its sign-in page); the others in Terminal, with the command to copy. The board looks again by itself when
// the page is looked at again, and on "Check again".
import { useEffect, useState } from "react";
import { api } from "../../lib/api";
import type { TeamAi } from "../../lib/api/types/huddle";
import type { ProviderInfo } from "../../lib/api/types/providers";
import { signInStep } from "../../lib/aiModels";
import { hostKind } from "../../lib/host";
import type { ProviderId } from "../../lib/models";
import { providerInfo, setProviders } from "../../hooks/useProviders";
import { ClaudeSignInSheet } from "../claudeSignin/ClaudeSignInSheet";
import { aiOf } from "../team/runsOn";
import { SOFTWARE } from "./joinText";

/** Where each maker says how to install it. */
const INSTALL: Record<ProviderId, { url: string; says: string }> = {
  claude: { url: "https://claude.com/claude-code", says: "claude.com/claude-code" },
  codex: { url: "https://developers.openai.com/codex/cli", says: "developers.openai.com/codex" },
  gemini: { url: "https://antigravity.google", says: "antigravity.google" },
  grok: { url: "https://x.ai/cli", says: "x.ai/cli" },
};

/** Whether the AI's software is on the board's computer. */
export function aiHere(providers: ProviderInfo[] | null, ais: TeamAi[] | null | undefined, id: ProviderId): boolean {
  const p = providerInfo(providers, id);
  return p ? p.installed : !!aiOf(ais, id) && !/installed/.test(aiOf(ais, id)?.why ?? "");
}

/** Asks the board to look at every AI again. */
export async function checkAis(): Promise<void> {
  const list = await api.refreshProviders();
  if (Array.isArray(list)) setProviders(list);
}

export function GetAi({ id, installed, then, onChecked, onClose }: {
  /** The last step, when coming back does more than going on ("Come back here. It is added once you are signed in."). */
  then?: string;
  id: ProviderId;
  installed: boolean;
  onChecked: () => Promise<unknown>;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [still, setStill] = useState<string | null>(null);
  const check = async (asked: boolean) => {
    setBusy(true);
    setStill(null);
    try {
      await checkAis();
      await onChecked();
      // Still here: this row goes away once the AI can run.
      if (asked) setStill(installed ? `${SOFTWARE[id]} isn't signed in yet.` : `${SOFTWARE[id]} isn't here yet.`);
    } catch (e) {
      if (asked) setStill((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    const onSee = () => { if (document.visibilityState === "visible") void check(false); };
    document.addEventListener("visibilitychange", onSee);
    window.addEventListener("focus", onSee);
    return () => {
      document.removeEventListener("visibilitychange", onSee);
      window.removeEventListener("focus", onSee);
    };
  }, []);
  if (id === "claude" && installed) return <ClaudeSignInSheet first onClose={() => { onClose(); void check(false); }} />;
  const step = signInStep(id, hostKind() === "mac");
  return (
    <div className="jn-get" role="group" aria-label={installed ? `Sign in to ${SOFTWARE[id]}` : `Install ${SOFTWARE[id]}`}>
      <ol>
        {!installed && <li>Install it from <a href={INSTALL[id].url} target="_blank" rel="noreferrer">{INSTALL[id].says}</a></li>}
        <li>{step.text}{step.command && <> and run <code>{step.command}</code></>}</li>
        <li>{then ?? "Come back here"}</li>
      </ol>
      {still && <p className="jn-still" role="status">{still}</p>}
      <div className="jn-get-acts">
        <button type="button" className="btn" disabled={busy} onClick={() => void check(true)}>{busy ? "Checking…" : "Check again"}</button>
        <button type="button" className="btn ghost" onClick={onClose}>Cancel</button>
      </div>
    </div>
  );
}
