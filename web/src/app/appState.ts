import { type McpState, type Profile, type Schedule, type Ticket } from "../lib/api";
import { toast } from "../components/toast";
import { hasOpenPr } from "../features/board/boardStats";

export const LAST_PROFILE = "ckanban.profile";
/** Last manual Ask choice on this device (core revision and face id, formerly only a face id). */
export const ASK_AI_KEY = "ckanban.askAi";
/** "Look around the board first" on setup's empty desk: it doesn't open by itself again on this board, in this browser. */
const setupSkipKey = (slug: string) => `ckanban.setupSkipped.${slug}`;
export function setupSkipped(slug: string): boolean {
  try { return localStorage.getItem(setupSkipKey(slug)) === "1"; } catch { return false; }
}
export function skipSetup(slug: string) {
  try { localStorage.setItem(setupSkipKey(slug), "1"); } catch {}
}

/** Board filter chips; several on = tickets matching any of them. */
export const NO_VIA = new Map<string, string>();
export const sameMap = (a: Map<string, string>, b: Map<string, string>) => a.size === b.size && [...a].every(([k, v]) => b.get(k) === v);

export const FILTERS = [
  { id: "you", label: "Needs you", test: (t: Ticket) => !!t.attention },
  { id: "running", label: "Running", test: (t: Ticket) => t.status === "in_progress" || !!t.running },
  // Only shown while a ticket on the board has one (a plain folder never does).
  { id: "pr", label: "Review link", test: hasOpenPr },
] as const;
export type FilterId = (typeof FILTERS)[number]["id"];

const DISMISSED = "ckanban.dismissedBanners";
/** The line about git and gh (App.tsx) stays closed for good on this device; other banners until the tab closes. */
const FOR_GOOD = "path:";
export function readDismissed(): Set<string> {
  const read = (where: () => Storage): string[] => {
    try { return JSON.parse(where().getItem(DISMISSED) ?? "[]"); } catch { return []; }
  };
  return new Set([...read(() => localStorage), ...read(() => sessionStorage)]);
}
export function saveDismissed(all: Set<string>) {
  const save = (where: () => Storage, good: boolean) => {
    try { where().setItem(DISMISSED, JSON.stringify([...all].filter((k) => k.startsWith(FOR_GOOD) === good))); } catch { /* storage unavailable */ }
  };
  save(() => localStorage, true);
  save(() => sessionStorage, false);
}

export const tildePath = (p: string) => p.replace(/^\/Users\/[^/]+/, "~");

/** Background load: retry once after a few seconds, then say so (quietly) instead of failing silently. */
/** The Inbox's safety reload while the page is shown (live updates may miss a main ticket's change). */
export const INBOX_SAFETY_MS = 60_000;
/** Least time between two live-update reloads of the Inbox (see refreshInboxSoon). */
export const INBOX_GAP_MS = 3000;

export function quiet<T>(load: () => Promise<T>, what: string, set: (v: T) => void) {
  load().then(set).catch(() => {
    setTimeout(() => load().then(set).catch(() => toast(`Couldn't load ${what}. It will retry when the connection comes back.`, { tone: "error", quiet: true })), 3000);
  });
}

export function readLast(): string | null {
  try {
    return localStorage.getItem(LAST_PROFILE);
  } catch {
    return null;
  }
}

/**
 * The one-time offer to set up proactive check-ins: what Claude could check (e.g. "Slack and Linear"), when a connected
 * Claude server for messages, issues, code or a calendar exists, the board has no check-in schedule yet and the user
 * hasn't dismissed it. Null: don't offer.
 */
export function checkinOffer(profile: Profile, mcp: McpState | null, schedules: Schedule[] | { checkin: boolean } | null): string | null {
  if (profile.checkinOfferDismissed || !mcp || !schedules) return null;
  if ("checkin" in schedules ? schedules.checkin : schedules.some((s) => s.quiet || s.tags?.includes("check-in"))) return null;
  const found: string[] = [];
  for (const [re, name] of [[/slack/i, "Slack"], [/linear/i, "Linear"], [/github/i, "GitHub"], [/gmail/i, "Gmail"], [/calendar/i, "your calendar"]] as const) {
    if (mcp.servers.some((x) => x.status === "connected" && re.test(x.name)) && !found.includes(name)) found.push(name);
  }
  if (!found.length) return null;
  return found.length === 1 ? found[0] : `${found.slice(0, -1).join(", ")} and ${found.at(-1)}`;
}

export function boardNeedLabel(count: number | undefined) {
  return count ? `${count} ${count === 1 ? "needs" : "need"} you` : "";
}
