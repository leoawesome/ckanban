// Pure helpers for plan usage at a glance: the header meters, the popup's rows and note, the phone More dot and the
// reset wording. No React, so tests can import them. One row per Claude account (or "Claude" alone), then one per
// other AI that reports plan windows (GET /api/providers order). Small fixed lists (a handful of AIs and accounts).
import type { ClaudeAccountsState } from "../../lib/api/types/claudeAccounts";
import type { PlanTotals } from "../../lib/api/types/usage";
import type { ProviderInfo } from "../../lib/api/types/providers";
import type { NamedBot } from "../avatar/avatarLook";
import { aiWindows, planName } from "../settings/aiSettingsText";
import { DEFAULT_ACCOUNT, several, usageOf } from "../claudeAccounts/accountsText";
import { usageWindows, type UsageResult, type UsageWindow } from "./usage";

/** One plan window as a row cell or tooltip line. */
export interface PlanCell {
  /** "5h", "Week", "Month", "Opus week". */
  label: string;
  /** The words for sentences: "5-hour", "week", "month", "Opus week". */
  word: string;
  percent: number;
  resetsAt: string | null;
  /** Its reset time has passed and fresh numbers haven't come yet: counts as 0% ("Reset, updating"). */
  reset?: boolean;
}

export interface PlanRow {
  /** "claude:default", "codex". */
  key: string;
  bot: NamedBot;
  /** "Claude A", "Claude", "Codex". */
  name: string;
  /** The account letter on the face (several Claude accounts only). */
  letter: string | null;
  plan: string | null;
  /** The Claude account's id (rows that switch new runs). */
  accountId: string | null;
  inUse: boolean;
  chrome: boolean;
  signedOut: boolean;
  /** The 5-hour window and the longer one (week or month); null shows "–". */
  short: PlanCell | null;
  long: PlanCell | null;
  /** Every other window (Claude's per-model weeks): counted in the meter, in the tooltip, a chip from 80%. */
  extra: PlanCell[];
}

const DAY = 24 * 3600_000;
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const pad = (n: number) => String(n).padStart(2, "0");
const clock = (d: Date) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;

function inWords(ms: number): string {
  const m = Math.max(1, Math.round(ms / 60_000));
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
}

/** Local calendar days from `now`'s day to `at`'s day (0 = today); rounded so a daylight-saving shift doesn't matter. */
function calendarDays(at: Date, now: number): number {
  const n = new Date(now);
  const start = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  return Math.round((start(at) - start(n)) / DAY);
}

/**
 * When a window resets, short enough for a cell, by local calendar day: "00:29 · in 1h 29m" within 24 hours, "Sun 23:00"
 * on a day 1 to 6 days after today, "Fri 18 Dec 04:03" up to 14 days and "8 Jan 11:17" beyond. A weekday alone never
 * names today's weekday, which would read as today. 24-hour clock.
 */
export function resetWords(iso: string | null, now = Date.now()): string | null {
  if (!iso) return null;
  const at = new Date(iso);
  const ms = at.getTime() - now;
  if (Number.isNaN(ms)) return null;
  // Passed: the caller shows "Reset, updating" (settleRows), never "now".
  if (ms <= 0) return null;
  if (ms < DAY) return `${clock(at)} · in ${inWords(ms)}`;
  const days = calendarDays(at, now);
  const day = `${at.getDate()} ${MONTHS[at.getMonth()]}`;
  if (days >= 1 && days <= 6) return `${WEEKDAYS[at.getDay()]} ${clock(at)}`;
  if (days <= 14) return `${WEEKDAYS[at.getDay()]} ${day} ${clock(at)}`;
  return `${day} ${clock(at)}`;
}

/** The when-part alone, for sentences ("until Sun 02:59"): no "· in 1h 29m". */
export function resetWhen(iso: string | null, now = Date.now()): string | null {
  return resetWords(iso, now)?.split(" · ")[0] ?? null;
}

const RESET_LINE = "Reset, updating";

/** The window's reset time has passed (its saved numbers are from before the reset). */
const passed = (c: PlanCell, now: number) => c.reset === true || (!!c.resetsAt && Date.parse(c.resetsAt) <= now);

/**
 * Rows as of `now`: a window whose reset time has passed counts as reset (0%, `reset`) until fresh numbers arrive with
 * a new reset time, so it is not full, has no chip, doesn't raise the meter, the note, Switch by itself or the More dot.
 */
export function settleRows(rows: PlanRow[], now = Date.now()): PlanRow[] {
  const settle = (c: PlanCell | null): PlanCell | null => (c && passed(c, now) ? { ...c, percent: 0, reset: true } : c);
  return rows.map((r) => ({ ...r, short: settle(r.short), long: settle(r.long), extra: r.extra.map((c) => settle(c)!) }));
}

/** A cell's reset line: "Back Sun 02:59" when the window is full, "Reset, updating" once its reset passed, else resetWords. */
export function cellReset(c: PlanCell, now = Date.now()): string | null {
  if (passed(c, now)) return RESET_LINE;
  const w = resetWords(c.resetsAt, now);
  if (!w) return null;
  return c.percent >= 100 ? `Back ${w}` : w;
}

/** Claude's window keys to a cell; null for the others (they go to `extra`). */
function claudeCell(w: UsageWindow): PlanCell {
  if (w.key === "five_hour") return { label: "5h", word: "5-hour", percent: w.percent, resetsAt: w.resetsAt };
  if (w.key === "seven_day") return { label: "Week", word: "week", percent: w.percent, resetsAt: w.resetsAt };
  // "seven_day_opus" → "Opus week"; anything else keeps its own label.
  const model = /^seven_day_(\w+)$/.exec(w.key)?.[1];
  const label = model ? `${model[0].toUpperCase()}${model.slice(1)} week` : w.label;
  return { label, word: label, percent: w.percent, resetsAt: w.resetsAt };
}

/** Another AI's window ("5 hour", "weekly", "monthly"). */
function aiCell(w: { label: string; percent: number; resetsAt: string | null }): PlanCell {
  const l = w.label.toLowerCase();
  if (/^5[ -]?h/.test(l)) return { label: "5h", word: "5-hour", percent: w.percent, resetsAt: w.resetsAt };
  if (l.startsWith("week")) return { label: "Week", word: "week", percent: w.percent, resetsAt: w.resetsAt };
  if (l.startsWith("month")) return { label: "Month", word: "month", percent: w.percent, resetsAt: w.resetsAt };
  return { label: w.label[0].toUpperCase() + w.label.slice(1), word: w.label, percent: w.percent, resetsAt: w.resetsAt };
}

/** Sort cells into the two columns and the rest. */
function columns(cells: PlanCell[]): Pick<PlanRow, "short" | "long" | "extra"> {
  const short = cells.find((c) => c.label === "5h") ?? null;
  const long = cells.find((c) => c.label === "Week" || c.label === "Month") ?? null;
  return { short, long, extra: cells.filter((c) => c !== short && c !== long) };
}

/** A's windows, with the 5-hour and week % the board keeps checking (GET /api/plan) when it has them. */
function aWindows(aUsage: UsageResult | null, plan: PlanTotals | null): UsageWindow[] {
  const p = plan?.plans.claude;
  return usageWindows(aUsage).map((w) => {
    const kept = w.key === "five_hour" ? p?.fiveHour : w.key === "seven_day" ? p?.week : null;
    return kept && kept.utilization !== null ? { ...w, percent: kept.utilization, resetsAt: kept.resetsAt ?? w.resetsAt } : w;
  });
}

/** Claude's rows: one per account in letter order, or one "Claude" row with a single account. */
export function claudeRows(accounts: ClaudeAccountsState | null, aUsage: UsageResult | null, plan: PlanTotals | null): PlanRow[] {
  if (!several(accounts)) {
    return [{ key: "claude:default", bot: "claude", name: "Claude", letter: null, plan: null, accountId: null, inUse: false, chrome: false, signedOut: false,
      ...columns(aWindows(aUsage, plan).map(claudeCell)) }];
  }
  return [...accounts.accounts].sort((a, b) => a.name.localeCompare(b.name)).map((a) => {
    const signedOut = a.signedIn === false && a.id !== DEFAULT_ACCOUNT;
    const ws = signedOut ? [] : a.id === DEFAULT_ACCOUNT ? aWindows(aUsage, plan) : usageWindows(usageOf(a, aUsage));
    return {
      key: `claude:${a.id}`, bot: "claude" as const, name: `Claude ${a.name}`, letter: a.name, plan: null, accountId: a.id,
      inUse: a.id === accounts.active, chrome: a.id === accounts.chrome, signedOut, ...columns(ws.map(claudeCell)),
    };
  });
}

const BOTS: NamedBot[] = ["codex", "gemini", "grok"];

/** The other AIs that report plan windows (signed in), in the server's order. */
export function otherRows(list: ProviderInfo[] | null, now = Date.now()): PlanRow[] {
  return settleRows((list ?? []).flatMap((info) => {
    if (info.id === "claude" || !BOTS.includes(info.id as NamedBot)) return [];
    // now=0: keep the saved reset times so settleRows marks a passed window "Reset, updating" (aiWindows drops them).
    const ws = aiWindows(info, 0);
    if (!ws.length) return [];
    return [{ key: info.id, bot: info.id as NamedBot, name: info.name, letter: null, plan: planName(info), accountId: null,
      inUse: false, chrome: false, signedOut: false, ...columns(ws.map(aiCell)) }];
  }), now);
}

/** Every window of a row. */
export const rowCells = (r: PlanRow): PlanCell[] => [r.short, r.long, ...r.extra].filter((c): c is PlanCell => !!c);

/** The meter's number: the fullest window's %, rounded; null without numbers. */
export function meterPercent(r: PlanRow): number | null {
  const cells = rowCells(r);
  return cells.length ? Math.round(Math.max(...cells.map((c) => c.percent))) : null;
}

export const isFull = (r: PlanRow): boolean => rowCells(r).some((c) => c.percent >= 100);

/** "46%", or "Full" at 100%. */
export function meterText(r: PlanRow): string {
  const p = meterPercent(r);
  return p === null ? "–" : p >= 100 ? "Full" : `${p}%`;
}

/** The full window that decides when the row is back: the one that resets last. */
function fullCell(r: PlanRow): PlanCell | null {
  const full = rowCells(r).filter((c) => c.percent >= 100);
  if (!full.length) return null;
  return full.reduce((a, b) => ((Date.parse(b.resetsAt ?? "") || 0) > (Date.parse(a.resetsAt ?? "") || 0) ? b : a));
}

/** The row's chips, in order: "In use", "Chrome", "Week full", "Opus week 85%", "Signed out". */
export function rowChips(r: PlanRow): { text: string; tone: "use" | "chrome" | "full" | "warn" | "plain" }[] {
  const chips: { text: string; tone: "use" | "chrome" | "full" | "warn" | "plain" }[] = [];
  if (r.inUse) chips.push({ text: "In use", tone: "use" });
  if (r.chrome) chips.push({ text: "Chrome", tone: "chrome" });
  if (r.signedOut) chips.push({ text: "Signed out", tone: "plain" });
  const full = rowCells(r).filter((c) => c.percent >= 100);
  if (full.length === 1 && (full[0].label === "Week" || full[0].label === "5h")) chips.push({ text: `${full[0].label === "5h" ? "5-hour" : "Week"} full`, tone: "full" });
  else if (full.length) chips.push({ text: "Full", tone: "full" });
  for (const c of r.extra) if (c.percent >= 80 && c.percent < 100) chips.push({ text: `${c.label} ${Math.round(c.percent)}%`, tone: "warn" });
  return chips;
}

/** The tooltip under a meter: name and role, then each window ("Week: 37%, resets Sun 23:00"). */
export function meterTip(r: PlanRow, now = Date.now()): { title: string; lines: string[] } {
  const role = [r.inUse ? "In use for new runs" : null, r.chrome ? "Chrome" : null].filter(Boolean).join(" · ");
  const lines = rowCells(r).map((c) => {
    if (passed(c, now)) return `${c.word[0].toUpperCase()}${c.word.slice(1)}: 0%, reset, updating`;
    const w = resetWords(c.resetsAt, now);
    return `${c.word[0].toUpperCase()}${c.word.slice(1)}: ${Math.round(c.percent)}%${w ? `, ${c.percent >= 100 ? "back" : "resets"} ${w}` : ""}`;
  });
  if (r.chrome && isFull(r)) lines.push("Chrome tickets wait until it is back.");
  else if (r.chrome) lines.push("Chrome tickets run here.");
  return { title: role ? `${r.name} · ${role}` : r.name, lines };
}

/** One meter in words, for the group's aria-label: "Claude B 46%, in use". */
export function meterSays(r: PlanRow): string {
  const p = meterPercent(r);
  return [`${r.name} ${p !== null && p >= 100 ? "full" : `${p ?? 0}%`}`, r.inUse ? "in use" : null, r.chrome ? "Chrome" : null].filter(Boolean).join(", ");
}

/** The most meters the header shows; the rest fold into "+N". */
export const MAX_METERS = 6;

/** The meters to draw and how many fold into "+N" (0: no fold). Only rows with numbers get a meter. */
export function foldMeters(rows: PlanRow[], max = MAX_METERS): { shown: PlanRow[]; more: number } {
  const withNumbers = rows.filter((r) => meterPercent(r) !== null);
  return withNumbers.length > max ? { shown: withNumbers.slice(0, max), more: withNumbers.length - max } : { shown: withNumbers, more: 0 };
}

/** Plain name of a Claude account in sentences: "A", or "Claude" with one account. */
const who = (r: PlanRow) => r.letter ?? r.name;

/**
 * The account Switch by itself moves new runs to when `active` is full, as the server picks it
 * (`Accounts::ran_out` in rust/core/src/claude_accounts.rs): the next one after it in the server's list order, wrapping
 * round, that has usage left and is signed in. null when none has.
 */
function nextWithRoom(claude: PlanRow[], accounts: ClaudeAccountsState, active: PlanRow): PlanRow | null {
  const ids = accounts.accounts.map((a) => a.id);
  const at = ids.indexOf(active.accountId ?? "");
  for (let k = 1; k < ids.length; k++) {
    const r = claude.find((x) => x.accountId === ids[(at + k) % ids.length]);
    if (r && !isFull(r)) return r;
  }
  return null;
}

/**
 * The popup's note, only when it has something to say: every Claude account full, the account new runs use full, or
 * the home account full while new runs moved to another one. With Switch by itself on, the full account in use says
 * where new runs move instead of asking for a tap. null otherwise.
 */
export function noteText(rows: PlanRow[], accounts: ClaudeAccountsState | null, now = Date.now()): string | null {
  const claude = rows.filter((r) => r.bot === "claude" && !r.signedOut && rowCells(r).length > 0);
  if (!claude.length) return null;
  const backAt = (r: PlanRow) => fullCell(r)?.resetsAt ?? null;
  if (claude.every(isFull)) {
    const first = claude.map(backAt).filter((x): x is string => !!x).sort((a, b) => Date.parse(a) - Date.parse(b))[0] ?? null;
    const when = resetWhen(first, now);
    if (claude.length === 1) {
      const c = fullCell(claude[0])!;
      return `${who(claude[0])}'s ${c.word} is used up. Claude tickets wait${when ? ` until ${when}` : ""}.`;
    }
    return `Every Claude account is full. Claude tickets wait${when ? ` until ${when}` : ""}.`;
  }
  if (!several(accounts)) return null;
  const home = claude.find((r) => r.accountId === accounts.home);
  const active = claude.find((r) => r.inUse);
  if (home && active && home !== active && isFull(home) && !isFull(active)) {
    const when = resetWhen(backAt(home), now);
    const until = when ? ` until ${when}, then go back to ${who(home)}` : "";
    return `${who(home)}'s ${fullCell(home)!.word} is used up. New runs use ${who(active)}${until}.`;
  }
  if (active && isFull(active)) {
    const next = accounts.auto ? nextWithRoom(claude, accounts, active) : null;
    if (next) return `${who(active)}'s ${fullCell(active)!.word} is used up. New runs move to ${who(next)} by themselves.`;
    const when = resetWhen(backAt(active), now);
    return `${who(active)}'s ${fullCell(active)!.word} is used up. New Claude runs wait${when ? ` until ${when}` : ""}: tap another account to switch.`;
  }
  return null;
}

/**
 * The words the switch toast adds when the account just picked (`to`) is full as of `now` (a window at 100% whose
 * reset hasn't passed): what new runs do next, as the server does it. A run on a full account hits its limit at once;
 * with Switch by itself on, `Accounts::ran_out` then moves new runs to the next account with room and the run carries
 * on there, but Chrome tickets stay on Chrome's account. With it off, or no account with room, they wait for the reset.
 * `accounts` is the state after the switch. null when the account isn't full (or has no numbers).
 */
export function switchWarning(rows: PlanRow[], accounts: ClaudeAccountsState, to: string, now = Date.now()): string | null {
  const claude = settleRows(rows, now).filter((r) => r.bot === "claude" && !r.signedOut && rowCells(r).length > 0);
  const picked = claude.find((r) => r.accountId === to);
  if (!picked || !isFull(picked)) return null;
  const full = fullCell(picked)!;
  const when = resetWhen(full.resetsAt, now);
  const until = when ? ` until ${when}` : "";
  const head = `${who(picked)}'s ${full.word} is full, so`;
  const next = accounts.auto ? nextWithRoom(claude, accounts, picked) : null;
  if (!next) return `${head} Claude tickets wait${until}.`;
  const chrome = accounts.chrome === to ? ` Chrome tickets wait${until}.` : "";
  return `${head} new runs move to ${who(next)} by themselves.${chrome}`;
}

/** What the board's runs line says: "5 tickets working · 6 runs · 2 waiting for the folder · Mac kept awake". */
export function runsLine(b: { runs: number; slots: number; queued: number; agents: number; awake: boolean }, machine = "Mac"): string {
  const n = (k: number, one: string, many: string) => `${k} ${k === 1 ? one : many}`;
  const parts = b.runs === 0 && b.slots === 0 ? ["Nothing running"] : [n(b.slots, "ticket working", "tickets working"), n(b.runs, "run", "runs")];
  if (b.queued > 0) parts.push(`${b.queued} waiting for the folder`);
  if (b.agents > 0) parts.push(n(b.agents, "huddle teammate", "huddle teammates"));
  if (b.awake) parts.push(`${machine} kept awake`);
  return parts.join(" · ");
}

/**
 * The phone More dot: lights when the Claude account new runs use, or Chrome's account, is full, or another signed-in
 * AI is full. `says` is the screen-reader text ("Claude B is full"); null when the dot stays off.
 */
export function moreUsageAlert(rows: PlanRow[]): string | null {
  const full = rows.filter((r) => isFull(r) && !r.signedOut && (r.bot !== "claude" || r.inUse || r.chrome || !r.letter));
  if (!full.length) return null;
  return `${full.map((r) => r.name).join(", ")} ${full.length === 1 ? "is" : "are"} full`;
}
