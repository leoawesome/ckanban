// Plain words for the Remote agents section (Phone access → Your web address); no React, so tests can import them.

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const dayStart = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();

/** "today", "yesterday", "3 Dec", or "3 Dec 2025" when it isn't this year. */
export function dayText(iso: string, now = new Date()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const days = Math.round((dayStart(now) - dayStart(d)) / 86_400_000);
  if (days === 0) return "today";
  if (days === 1) return "yesterday";
  const base = `${d.getDate()} ${MONTHS[d.getMonth()]}`;
  return d.getFullYear() === now.getFullYear() ? base : `${base} ${d.getFullYear()}`;
}

/** "Used just now", "Used 4 min ago", "Used 2 h ago", "Used 3 Dec". */
export function usedText(iso: string, now = new Date()): string {
  const s = Math.max(0, Math.round((now.getTime() - new Date(iso).getTime()) / 1000));
  if (s < 60) return "Used just now";
  if (s < 3600) return `Used ${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `Used ${Math.floor(s / 3600)} h ago`;
  return `Used ${dayText(iso, now)}`;
}

/** The meta line under an agent's name: "Added today · 12 actions" or "Added 3 Dec · never used". */
export function agentMeta(a: { addedAt: string; lastUsedAt: string | null; actions: number }, now = new Date()): string {
  const added = `Added ${dayText(a.addedAt, now)}`;
  if (!a.lastUsedAt && !a.actions) return `${added} · never used`;
  return `${added} · ${a.actions} ${a.actions === 1 ? "action" : "actions"}`;
}

/** The label on a revoked agent: "Revoked today", "Revoked 3 Dec". */
export function revokedText(iso: string, now = new Date()): string {
  return `Revoked ${dayText(iso, now)}`;
}

/** A tool's name in plain words: "create_ticket" → "Create ticket". */
export function toolText(tool: string): string {
  const s = tool.replace(/^mcp__[^_]+__/, "").replace(/[_-]+/g, " ").trim();
  return s ? s[0].toUpperCase() + s.slice(1) : tool;
}

/** Date and time of a log line: "14:05" today, "3 Dec 14:05" before. */
export function logTime(iso: string, now = new Date()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  const day = dayText(iso, now);
  return day === "today" ? hm : `${day === "yesterday" ? "Yesterday" : day} ${hm}`;
}

/** The line shown while Cloudflare hasn't opened the agent address for an active agent; null when there's nothing to say. */
export function addressText(s: { enabled: boolean; addressError: string | null }): string | null {
  if (!s.enabled || !s.addressError) return null;
  // The server's reason also says agents can't reach /mcp; this line already says so.
  const why = s.addressError.replace(/;\s*agents can't reach \/mcp until it works/, "").replace(/[.\s]+$/, "");
  return `Cloudflare hasn't opened the agent address yet: ${why}. It will try again.`;
}

/**
 * After a revoke: "Stopped 2 runs it started.", "Stopped 2 runs and moved 1 waiting ticket back to Backlog.",
 * "Moved 1 waiting ticket back to Backlog.", or "" when it did neither.
 */
export function stoppedText(n: number, queued = 0): string {
  const runs = `${n} ${n === 1 ? "run" : "runs"}`;
  const moved = `moved ${queued} waiting ${queued === 1 ? "ticket" : "tickets"} back to Backlog`;
  if (!(queued > 0)) return n > 0 ? `Stopped ${runs} it started.` : "";
  return n > 0 ? `Stopped ${runs} and ${moved}.` : `${moved[0].toUpperCase()}${moved.slice(1)}.`;
}
