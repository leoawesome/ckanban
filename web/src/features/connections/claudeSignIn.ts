import type { McpServer } from "../../lib/api/types/connections";

export function canLogin(s: McpServer): boolean {
  return s.scope !== "claude.ai" && (s.transport === "http" || s.transport === "sse");
}

/** Name without the "claude.ai " prefix: the card shows a claude.ai badge instead. */
export const shortName = (s: Pick<McpServer, "name" | "scope">) => (s.scope === "claude.ai" ? s.name.replace(/^claude\.ai\s+/, "") : s.name);
