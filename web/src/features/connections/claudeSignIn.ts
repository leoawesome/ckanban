import type { McpServer } from "../../lib/api/types/connections";

/**
 * Signing in to one of Claude's tools, shared by the Connections window's Claude's own rows and the chat's connect box
 * (ConnectBox.tsx): which tools the board can sign in to, the claude.ai connectors page and the short name a card shows.
 * The paste fallback for a sign-in finished on another device is PasteRedirect.tsx.
 */

/** The board can sign in to it: a claude.ai connector or an online tool (a program on this Mac has no sign-in). */
export function canLogin(s: McpServer): boolean {
  return s.scope === "claude.ai" || s.transport === "http" || s.transport === "sse";
}

/** Where claude.ai connectors are connected (a fixed page, never a link from Claude). */
export const CLAUDE_AI_CONNECTORS = "https://claude.ai/settings/connectors";

/** Name without the "claude.ai " prefix: the card shows a claude.ai badge instead. */
export const shortName = (s: Pick<McpServer, "name" | "scope">) => (s.scope === "claude.ai" ? s.name.replace(/^claude\.ai\s+/, "") : s.name);
