import { useState, type ReactNode } from "react";
import { toast } from "../../components/toast";
import { api } from "../../lib/api";
import type { AiTool } from "../../lib/api/types/aiTools";
import { hostKind } from "../../lib/host";
import { updateAi } from "../update/AiUpdateBanner";
import { versionLine } from "../update/aiUpdateText";

/** An AI's last line: its plan, the installed version and what updates it, then Update or its progress, then `children`. */
export function AiVersion({ tool, plan, children }: { tool: AiTool | null | undefined; plan?: string | null; children?: ReactNode }) {
  const [asking, setAsking] = useState(false);
  const line = versionLine(tool);
  const run = async (f: () => Promise<void>) => {
    setAsking(true);
    await f();
    setAsking(false);
  };
  const open = async () => {
    if (!tool) return;
    try {
      await api.openAiTool(tool.id);
      toast(`${tool.app} is open on your ${hostKind() === "mac" ? "Mac" : "computer"}.`);
    } catch (e) {
      toast((e as Error).message, { tone: "error" });
    }
  };
  const busy = line?.action === "updating" || line?.action === "waiting";
  return (
    <div className="bset-ai-version">
      <span className="bset-ai-version-text" role="status">
        {[plan, line?.text].filter(Boolean).join(" · ")}
        {line?.error && <span className="field-error">{line.error}</span>}
      </span>
      <span className="bset-ai-acts">
        {tool && (line?.action === "update" || line?.action === "retry") && (
          <button type="button" className="btn" disabled={asking} aria-label={`${line.action === "retry" ? "Try again to update" : "Update"} ${tool.name}`} onClick={() => void run(() => updateAi(tool.id))}>
            {line.action === "retry" ? "Try again" : "Update"}
          </button>
        )}
        {busy && <button type="button" className="btn" disabled><span className="spinner" aria-hidden />{line?.action === "waiting" ? "Waiting…" : "Updating…"}</button>}
        {tool && line?.action === "open" && <button type="button" className="btn" disabled={asking} onClick={() => void run(open)}>Open {tool.app}</button>}
        {children}
      </span>
    </div>
  );
}
