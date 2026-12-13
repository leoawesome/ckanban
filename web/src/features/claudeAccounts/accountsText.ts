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

/** The toast after a switch; `full`: what happens next when the account is full (`switchWarning` in usage/planRows.ts). */
export function switchedText(s: ClaudeAccountsState, to: string, full: string | null = null): string {
  const a = accountById(s, to)?.name ?? "?";
  const c = accountById(s, s.chrome)?.name ?? "A";
  const parts = [`New runs use ${a}.`, full, to === s.chrome ? null : `Chrome tickets stay on ${c}.`];
  return parts.filter(Boolean).join(" ");
}

/** The card's line about its run's account: "Runs on B", "Uses your Chrome · runs on A". */
export function cardAccountLine(t: { claudeAccount?: { name: string; chrome: boolean } | null }): string | null {
  const a = t.claudeAccount;
  if (!a) return null;
  return a.chrome ? `Uses your Chrome · runs on ${a.name}` : `Runs on ${a.name}`;
}

type ChromeWaitTicket = { claudeAccount?: { name: string; chrome: boolean } | null; limit?: { resetAt: string; chrome?: boolean } | null };

/** Waits for Chrome's account because it picked the user's own Chrome (the limit says so; older waits only have claudeAccount). */
const waitsForChrome = (t: ChromeWaitTicket): boolean => !!t.claudeAccount && (t.limit?.chrome ?? t.claudeAccount.chrome);

/** A ticket set to use the user's own Chrome, waiting on the usage limit: "Waiting for A: it uses your Chrome". */
export function chromeWaitText(t: ChromeWaitTicket): string | null {
  return waitsForChrome(t) ? `Waiting for ${t.claudeAccount!.name}: it uses your Chrome` : null;
}

/** Why it waits for Chrome's account (`limit.chromeWhy`), for the ticket view's details. Only a Chrome pick does now;
 *  older waits may carry other reasons, which no longer keep a ticket on Chrome's account. */
export function chromeWhyText(why: string | null | undefined): string | null {
  return why === "browser" ? "It is set to use your own Chrome, and Claude in Chrome works only on that account." : null;
}

/**
 * The account "Continue on B" would use: the one new runs use when it isn't Chrome's, is signed in and has usage left,
 * else the first such one in list order (the server picks the same way and answers 409 when there is none).
 * aUsage: A's usage (/api/usage); unknown usage counts as usable, the server has the last word.
 */
export function otherAccount(s: ClaudeAccountsState | null, aUsage: UsageResult | null = null): ClaudeAccount | null {
  if (!several(s)) return null;
  const ok = (a: ClaudeAccount) => a.id !== s.chrome && a.signedIn !== false && !outOfUsage(usageOf(a, aUsage));
  const active = accountById(s, s.active);
  if (active && ok(active)) return active;
  return s.accounts.find(ok) ?? null;
}

/** The hint under "Continue on B" for a ticket that waits for Chrome's account: the choice lasts for the chat. */
export const runOnOtherHint = (name: string): string =>
  `This chat keeps running on ${name}, without Claude in Chrome, until you switch back.`;

/** A ticket set to use the user's own Chrome (a Chrome pick in `browsers`, or the old `chrome` field), as the server's
 *  `claude_accounts::chrome_why` decides. */
const picksChrome = (t: { browsers?: { kind: string }[] | null; chrome?: string | null }): boolean =>
  !!t.browsers?.some((b) => b.kind === "chrome") || !!t.chrome;

/**
 * The line above a chat's message box while it runs on another account (`noChromeRun`, which names the account by
 * id): the account's name, Chrome's account's name for "Use A again", and noChrome: whether to add "without Claude in
 * Chrome" (the choice was made on a wait for Chrome's account, `noChromeRun.chrome`; older choices lack it, then
 * whether the ticket picked Chrome). Null with one account or none chosen.
 */
export function noChromeRunLine(
  t: { noChromeRun?: { account: string; chrome?: boolean } | null; browsers?: { kind: string }[] | null; chrome?: string | null },
  s: ClaudeAccountsState | null,
): { on: string; chrome: string; noChrome: boolean } | null {
  const id = t.noChromeRun?.account;
  if (!id || !several(s)) return null;
  const noChrome = t.noChromeRun!.chrome ?? picksChrome(t);
  return { on: accountById(s, id)?.name ?? id, chrome: accountById(s, s.chrome)?.name ?? "A", noChrome };
}

/**
 * The account a ticket waiting on a Claude usage limit can continue on now ("Continue on B"): otherAccount, when it
 * isn't the one the ticket waits on. Null for other waits (another AI's limit, one account).
 */
export function continueAccount(t: { outcome?: string | null; limit?: { account?: string | null; provider?: string } | null }, s: ClaudeAccountsState | null, aUsage: UsageResult | null = null): ClaudeAccount | null {
  const waitsOn = t.limit?.account;
  if (t.outcome !== "limit" || !waitsOn || t.limit?.provider) return null;
  const other = otherAccount(s, aUsage);
  return other && other.id !== waitsOn ? other : null;
}

/** "Continue on B". */
export const continueOnLabel = (name: string): string => `Continue on ${name}`;

/** A run whose account ran out and carried on with another: "A ran out at 17:42. Carrying on with B." */
export function accountSwapText(t: { accountSwap?: { from: string; to: string; at: string } | null }, now = Date.now()): string | null {
  const s = t.accountSwap;
  return s ? `${s.from} ran out at ${clockTime(s.at, now)}. Carrying on with ${s.to}.` : null;
}

/** The line under "Switch by itself": "When one runs out, use the next. Back to A when it resets." */
export function autoSwitchLine(s: ClaudeAccountsState): string {
  return `When one runs out, use the next. Back to ${accountById(s, s.home)?.name ?? "A"} when it resets.`;
}

/** The card badge for that wait: "Waiting for A · starts 4:00" (null for other tickets). */
export function chromeLimitLabel(t: ChromeWaitTicket, now = Date.now()): string | null {
  if (!waitsForChrome(t)) return null;
  const name = t.claudeAccount!.name;
  return t.limit?.resetAt ? `Waiting for ${name} · starts ${clockTime(t.limit.resetAt, now)}` : `Waiting for ${name}`;
}
