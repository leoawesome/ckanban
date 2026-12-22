// The AI tools' versions and updates (GET /api/ai-tools). Asked once per page; the `ai-tools.updated` event keeps it
// current. A board without the route (older) shows nothing.
import { useEffect, useState } from "react";
import { api } from "../lib/api";
import type { AiTool } from "../lib/api/types/aiTools";

let kept: AiTool[] | null = null;
let asked = false;
const listeners = new Set<() => void>();

/** What the server said (an answer or the event). */
export function setAiTools(list: AiTool[] | null): void {
  kept = Array.isArray(list) ? list : null;
  asked = !!kept;
  listeners.forEach((l) => l());
}

export function useAiTools(): AiTool[] | null {
  const [, tick] = useState(0);
  useEffect(() => {
    const f = () => tick((n) => n + 1);
    listeners.add(f);
    if (!asked) {
      asked = true;
      api.aiTools().then(setAiTools, () => { asked = false; });
    }
    return () => void listeners.delete(f);
  }, []);
  return kept;
}
