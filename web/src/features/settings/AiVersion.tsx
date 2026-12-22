import { useState } from "react";
import { toast } from "../../components/toast";
import { api } from "../../lib/api";
import type { AiTool } from "../../lib/api/types/aiTools";
import { hostKind } from "../../lib/host";
import { updateAi } from "../update/AiUpdateBanner";
import { versionLine } from "../update/aiUpdateText";

/** The version row on an AI's card: the installed version, then Update, its progress, "Up to date" or the app that updates it. */
export function AiVersion({ tool }: { tool: AiTool | null | undefined }) {
  const [asking, setAsking] = useState(false);
  const line = versionLine(tool);
  if (!tool || !line) return null;
  const run = async (f: () => Promise<void>) => {
    setAsking(true);
    await f();
    setAsking(false);
  };
  const open = async () => {
    try {
      await api.openAiTool(tool.id);
      toast(`${tool.app} is open on your ${hostKind() === "mac" ? "Mac" : "computer"}.`);
    } catch (e) {
      toast((e as Error).message, { tone: "error" });
    }
  };
  const busy = line.action === "updating" || line.action === "waiting";
  return (
    <div className="bset-ai-version">
      <span className="bset-ai-version-text" role="status">
        {line.text}
        {line.error && <span className="field-error">{line.error}</span>}
      </span>
      {(line.action === "update" || line.action === "retry") && (
        <button type="button" className="btn primary" disabled={asking} aria-label={`${line.action === "retry" ? "Try again to update" : "Update"} ${tool.name}`} onClick={() => void run(() => updateAi(tool.id))}>
          {line.action === "retry" ? "Try again" : "Update"}
        </button>
      )}
      {busy && <button type="button" className="btn" disabled><span className="spinner" aria-hidden />{line.action === "waiting" ? "Waiting…" : "Updating…"}</button>}
      {line.action === "open" && <button type="button" className="btn" disabled={asking} onClick={() => void run(open)}>Open {tool.app}</button>}
      {line.action === "upToDate" && <span className="muted">Up to date</span>}
    </div>
  );
}
