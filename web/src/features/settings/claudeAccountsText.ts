// Words for the Accounts list on the Claude card. Plain helpers, no React, so tests can import them.
import type { ClaudeAccount, ClaudeAccounts } from "../../lib/api/types/claudeSignin";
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

/** Why "Switch by itself" can't do its work now: fewer than two accounts are signed in. `row` is for the closed Accounts
 *  row, `help` for the switch. Null while it can, while it is off, and while any sign-in isn't known. */
export function cantSwitch({ accounts, auto }: Pick<ClaudeAccounts, "accounts" | "auto">): { row: string; help: string } | null {
  if (!auto || accounts.length < 2 || accounts.some((a) => a.signedIn === null)) return null;
  const out = accounts.filter((a) => a.signedIn === false);
  const left = accounts.length - out.length;
  if (left > 1) return null;
  return {
    row: out.length === 1 ? `${out[0].name} signed out` : `${out.length} accounts signed out`,
    help: `Can't switch now: ${left ? "only one" : "no"} account is signed in.`,
  };
}

/** What "Use extra credit" does as it stands. Off, work moves on only when "Switch by itself" can really do that. */
export function creditHelp(list: Pick<ClaudeAccounts, "accounts" | "auto" | "credit">): string {
  if (list.credit) return "Work already going keeps going past your plan's limit. This can cost extra. New tickets wait.";
  return list.auto && list.accounts.length > 1 && !cantSwitch(list)
    ? "At the limit, work moves to your other account or waits for the reset."
    : "At the limit, work waits for the reset, then carries on.";
}

/** "Second account" inside a sentence. */
export const nameInText = (name: string): string => name.charAt(0).toLowerCase() + name.slice(1);
