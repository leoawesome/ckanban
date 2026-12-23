/** Lines of a sample board's files in the format the board writes (gen-board.ts, scripts/practice-board.ts). */

/** A new ticket's file (frontmatter, no description). `extra` values: text goes in as it is (quote what YAML needs quoted). */
export function ticketText(id: string, title: string, status: string, order: number, at: string, extra: Record<string, unknown> = {}): string {
  const fields: Record<string, unknown> = {
    id, title: JSON.stringify(title), status, mode: "interview", order, sessionId: null, worktree: null, branch: null, prUrl: null,
    outcome: null, lastActivity: null, lastRunAt: null, runCount: 0, error: null, createdAt: at, updatedAt: at, ...extra,
  };
  const lines = Object.entries(fields).map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`);
  return ["---", ...lines, "---", ""].join("\n");
}

/** Claude Code's folder name for a project path (`encodeProjectDir`). */
export const encodeProjectDir = (path: string) => path.replace(/[^a-zA-Z0-9]/g, "-");

/** One line of a Claude transcript. */
export function chatLine(sessionId: string, uuid: string, timestamp: string, role: "user" | "assistant", content: unknown, cwd?: string): string {
  return JSON.stringify({ type: role, uuid, sessionId, cwd, timestamp, message: { role, content } });
}
