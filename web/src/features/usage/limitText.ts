import { AI_NAMES, isProviderId, type ProviderId } from "../../lib/models";

/** The ticket fields these helpers read (kept free of api.ts so tests can import it). */
type Ticket = {
  status: string; outcome: string | null; running?: boolean;
  provider?: ProviderId | null; conversationProvider?: ProviderId | null;
  limit?: { resetAt?: string; auto: boolean; capped?: boolean; provider?: ProviderId } | null;
};

/** "4:00", "16:30" in local time; with the date when it is a day or more away. */
export function clockTime(iso: string, now = Date.now()): string {
  const at = new Date(iso);
  const t = `${at.getHours()}:${String(at.getMinutes()).padStart(2, "0")}`;
  if (at.getTime() - now < 20 * 3600_000) return t;
  return `${at.toLocaleDateString(undefined, { month: "short", day: "numeric" })}, ${t}`;
}

/** The AI whose limit it is: the limit's own (Claude's carries none), else the ticket's AI, else Claude. */
export function limitAi(t: Ticket): ProviderId {
  const id = t.limit?.provider ?? t.conversationProvider ?? t.provider;
  return isProviderId(id) ? id : "claude";
}

/** "Limit hit · continues at 4:00" (auto on), "Limit hit · resets 4:00" (off), or "Limit hit" once a continue is on its
 *  way. Another AI's limit names it: "Codex limit hit · continues at 4:00". */
export function limitLabel(t: Ticket, now = Date.now()): string {
  const ai = limitAi(t);
  const hit = ai === "claude" ? "Limit hit" : `${AI_NAMES[ai]} limit hit`;
  if (!t.limit) return hit;
  if (!t.limit.resetAt) return t.limit.auto && ai === "claude" ? "Waiting for Claude usage to reset" : hit;
  const at = clockTime(t.limit.resetAt, now);
  return t.limit.auto ? `${hit} · continues at ${at}` : `${hit} · resets ${at}`;
}

/** A paused step's line in "Where we are": "Hit the usage limit, resumes at 14:30" (auto), "…, resets at 14:30" (not).
 *  With `ai` (another AI than Claude): "Hit Codex's usage limit, …". */
export function pausedLine(p: { resumeAt: string | null; auto: boolean }, now = Date.now(), ai: ProviderId = "claude"): string {
  const hit = ai === "claude" ? "Hit the usage limit" : `Hit ${AI_NAMES[ai]}'s usage limit`;
  if (!p.resumeAt) return hit;
  return `${hit}, ${p.auto ? "resumes" : "resets"} at ${clockTime(p.resumeAt, now)}`;
}
