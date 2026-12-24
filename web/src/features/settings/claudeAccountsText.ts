// Words for the Accounts list on the Claude card. Plain helpers, no React, so tests can import them.
import type { ClaudeAccount } from "../../lib/api/types/claudeSignin";
import { clockTime } from "../usage/limitText";

/** One window's percent; a window whose reset has passed starts again from 0. */
function percent(a: ClaudeAccount, key: string, now: number): number | null {
  const w = a.usage?.windows?.find((x) => x.key === key);
  if (!w) return null;
  return w.resetsAt && Date.parse(w.resetsAt) <= now ? 0 : Math.round(w.percent);
}

/** Out of usage until its reset. */
export const isFull = (a: ClaudeAccount, now = Date.now()): boolean => !!a.fullUntil && Date.parse(a.fullUntil) > now;

/** "5h 100% · week 41% · Resets 19:10". */
export function accountUsage(a: ClaudeAccount, now = Date.now()): string {
  const five = percent(a, "five_hour", now), week = percent(a, "seven_day", now);
  return [
    five === null ? null : `5h ${five}%`,
    week === null ? null : `week ${week}%`,
    isFull(a, now) ? `Resets ${clockTime(a.fullUntil!, now)}` : null,
  ].filter(Boolean).join(" · ") || "No usage numbers yet";
}

/** The mark at the end of a row: a full account says so also while it is the one in use (nothing else has usage left). */
export function accountTag(a: ClaudeAccount, now = Date.now()): { tone: "ok" | "failed"; label: string } | null {
  if (a.signedIn === false) return null;
  if (isFull(a, now)) return { tone: "failed", label: "Full" };
  return a.inUse ? { tone: "ok", label: "In use" } : null;
}

/** "Second account" inside a sentence. */
export const nameInText = (name: string): string => name.charAt(0).toLowerCase() + name.slice(1);
