import { useState } from "react";
import { CloseIcon } from "../../components/icons";
import { toast } from "../../components/toast";
import { setAiTools, useAiTools } from "../../hooks/useAiTools";
import { aiRemoved, useProviders } from "../../hooks/useProviders";
import { usePhone } from "../../hooks/usePhone";
import { api } from "../../lib/api";
import type { ProviderId } from "../../lib/models";
import { aiUpdateView, andList, busyText, keysOf, newModelsText } from "./aiUpdateText";

/** Hidden lines, kept in this browser: a new version stays hidden until the next one. The last 40 are enough. */
const HIDDEN = "ckanban.aiUpdatesHidden";
const readHidden = (): Set<string> => {
  try { return new Set(JSON.parse(localStorage.getItem(HIDDEN) ?? "[]")); } catch { return new Set(); }
};

/** The user's click on Update or Try again, from the line or a card in Settings. */
export async function updateAi(id: ProviderId): Promise<void> {
  try {
    setAiTools(await api.updateAiTool(id));
  } catch (e) {
    toast(`Couldn't start the update: ${(e as Error).message || "the board didn't answer."}`, { tone: "error" });
  }
}

/**
 * The line about the AI tools (Claude, Codex, Gemini, Grok): newer versions with Update, the update under way, then
 * what came with it or why it failed. `UpdateBanner` shows it only while it has nothing to say about ckanban itself.
 */
export function AiUpdateBanner() {
  const providers = useProviders();
  const tools = useAiTools()?.filter((t) => !aiRemoved(providers, t.id)) ?? null;
  const phone = usePhone();
  const [hidden, setHidden] = useState(readHidden);
  const [asking, setAsking] = useState(false);
  const view = aiUpdateView(tools, hidden);
  if (!view) return null;

  const start = async (ids: ProviderId[]) => {
    setAsking(true);
    await Promise.all(ids.map(updateAi));
    setAsking(false);
  };
  const hide = (
    <button className="icon-btn" aria-label="Hide" title={view.kind === "new" ? "Hide until the next version" : "Hide"} onClick={() => {
      const next = new Set([...hidden, ...keysOf(view)].slice(-40));
      try { localStorage.setItem(HIDDEN, JSON.stringify([...next])); } catch {}
      setHidden(next);
    }}><CloseIcon size={14} /></button>
  );

  switch (view.kind) {
    case "new": {
      const [one, ...more] = view.tools;
      // No has-action: on a phone the short words share one row with the buttons (the versions are in Settings).
      return (
        <div className="banner update-banner" role="status" aria-live="polite">
          <span>
            {phone ? <b>{more.length ? `${view.tools.length} updates are out` : `${one.name} ${one.latest} is out`}</b> : more.length
              ? <><b>Updates are out:</b> {view.tools.map((t) => `${t.name} ${t.latest} (you have ${t.version})`).join(", ")}.</>
              : <><b>{one.name} {one.latest} is out</b> (you have {one.version}).</>}
          </span>
          <button className="btn primary" disabled={asking} onClick={() => void start(view.tools.map((t) => t.id))}>{more.length ? "Update all" : "Update"}</button>
          {hide}
        </div>
      );
    }
    case "busy":
      return (
        <div className="banner update-banner" role="status" aria-live="polite">
          <span className="update-line"><span className="spinner" aria-hidden />{busyText(view.tools)}</span>
        </div>
      );
    case "done":
      return (
        <div className="banner update-banner done" role="status" aria-live="polite">
          <span>
            <b>{view.tools.length === 1 ? `${view.tools[0].name} is updated to ${view.tools[0].update!.to}.` : `${andList(view.tools.map((t) => `${t.name} ${t.update!.to}`))} are installed.`}</b>
            {" "}{newModelsText(view.tools)}
          </span>
          {hide}
        </div>
      );
    case "failed": {
      const t = view.tool;
      return (
        <div className="banner update-banner fail has-action" role="alert">
          <span><b>{t.name} didn't update.</b> {t.update!.error}</span>
          {t.updateAvailable && <button className="btn" disabled={asking} onClick={() => void start([t.id])}>Try again</button>}
          {hide}
        </div>
      );
    }
  }
}
