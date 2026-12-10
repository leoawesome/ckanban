// Pure helpers for several Claude accounts (kept out of the components so tests can import them).
import type { ClaudeAccount, ClaudeAccountsState } from "../../lib/api/types/claudeAccounts";
import type { UsageResult } from "../usage/usage";
import { usageWindows } from "../usage/usage";
import { clockTime } from "../usage/limitText";

/** Account A: Claude Code's own sign-in on the Mac. */
export const DEFAULT_ACCOUNT = "default";

/** More than one account: the pill names the active one and cards say which one they ran on. */
export const several = (s: ClaudeAccountsState | null): s is ClaudeAccountsState => !!s && s.accounts.length > 1;

export const accountById = (s: ClaudeAccountsState, id: string): ClaudeAccount | undefined => s.accounts.find((a) => a.id === id);

/** An account's plan usage: A's is /api/usage (aUsage), every other one's comes with the list. */
export const usageOf = (a: ClaudeAccount, aUsage: UsageResult | null): UsageResult | null => (a.id === DEFAULT_ACCOUNT ? aUsage : a.usage);

/** The fullest window's % (for the row's bar), null without numbers. */
export function topPercent(u: UsageResult | null): number | null {
  const ws = usageWindows(u);
  return ws.length ? Math.max(...ws.map((w) => w.percent)) : null;
}

/** A window is at 100%: runs on this account wait until it resets. */
export const outOfUsage = (u: UsageResult | null): boolean => usageWindows(u).some((w) => w.percent >= 100);

/** The row's second line: "5-hour 12% · week 30%", "5-hour 100% · resets 14:00" when full, or what is missing. */
export function usageLine(a: ClaudeAccount, u: UsageResult | null, now = Date.now()): string {
  if (a.signedIn === false) return "Signed out";
  const ws = usageWindows(u);
  if (!ws.length) return a.id === DEFAULT_ACCOUNT || u ? "No usage numbers yet" : "Checking usage…";
  const r = (n: number) => `${Math.round(n)}%`;
  const five = ws.find((w) => w.key === "five_hour");
  const week = ws.find((w) => w.key === "seven_day");
  const full = ws.find((w) => w.percent >= 100 && w.resetsAt);
  const parts = [five ? `5-hour ${r(five.percent)}` : null, full?.resetsAt ? `resets ${clockTime(full.resetsAt, now)}` : week ? `week ${r(week.percent)}` : null];
  return parts.filter(Boolean).join(" · ");
}

/** The pill's first words: "Account B". */
export const accountLabel = (name: string): string => `Account ${name}`;

/** The toast after a switch. */
export function switchedText(s: ClaudeAccountsState, to: string): string {
  const a = accountById(s, to)?.name ?? "?";
  const c = accountById(s, s.chrome)?.name ?? "A";
  return to === s.chrome ? `New runs use ${a}.` : `New runs use ${a}. Chrome tickets stay on ${c}.`;
}

/** The card's line about its run's account: "Runs on B", "Uses Chrome · runs on A". */
export function cardAccountLine(t: { claudeAccount?: { name: string; chrome: boolean } | null }): string | null {
  const a = t.claudeAccount;
  if (!a) return null;
  return a.chrome ? `Uses Chrome · runs on ${a.name}` : `Runs on ${a.name}`;
}

/** A Chrome ticket waiting on the usage limit: "Uses Chrome, so it waits for A. Starts at 22:00." */
export function chromeWaitText(t: { claudeAccount?: { name: string; chrome: boolean } | null; limit?: { resetAt: string } | null }, now = Date.now()): string | null {
  const a = t.claudeAccount;
  if (!a?.chrome) return null;
  const at = t.limit?.resetAt ? ` Starts at ${clockTime(t.limit.resetAt, now)}.` : "";
  return `Uses Chrome, so it waits for ${a.name}.${at}`;
}

/** A run whose account ran out and carried on with another: "A ran out at 17:42. Carrying on with B." */
export function accountSwapText(t: { accountSwap?: { from: string; to: string; at: string } | null }, now = Date.now()): string | null {
  const s = t.accountSwap;
  return s ? `${s.from} ran out at ${clockTime(s.at, now)}. Carrying on with ${s.to}.` : null;
}

/** The line under "Switch by itself": "When one runs out, use the next. Back to A when it resets." */
export function autoSwitchLine(s: ClaudeAccountsState): string {
  return `When one runs out, use the next. Back to ${accountById(s, s.home)?.name ?? "A"} when it resets.`;
}

/** The card badge for that wait: "Chrome's account A is out · starts 4:00" (null for other tickets). */
export function chromeLimitLabel(t: { claudeAccount?: { name: string; chrome: boolean } | null; limit?: { resetAt: string } | null }, now = Date.now()): string | null {
  const a = t.claudeAccount;
  if (!a?.chrome) return null;
  return t.limit?.resetAt ? `Chrome's account ${a.name} is out · starts ${clockTime(t.limit.resetAt, now)}` : `Chrome's account ${a.name} is out`;
}
