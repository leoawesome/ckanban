// Pure helpers for plan usage at a glance: the header meters, the popup's rows and note, the phone Menu dot.
import type { PlanTotals } from "../../lib/api/types/usage";
import type { ProviderInfo } from "../../lib/api/types/providers";
import type { NamedBot } from "../avatar/avatarLook";
import { aiWindows, planName } from "../settings/aiSettingsText";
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
  /** "claude", "codex". */
  key: string;
  bot: NamedBot;
  name: string;
  plan: string | null;
  /** The 5-hour window and the longer one (week or month); null: the AI has no such window, and no line for it. */
  short: PlanCell | null;
  long: PlanCell | null;
  /** Every other window (Claude's per-model weeks): counted in the meter, in the tooltip, a chip from 80%. */
  extra: PlanCell[];
}

const DAY = 24 * 3600_000;
export const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
export const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const pad = (n: number) => String(n).padStart(2, "0");
export const clock = (d: Date) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;

function inWords(ms: number): string {
  const m = Math.max(1, Math.round(ms / 60_000));
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
}

/** Local calendar days from `now`'s day to `at`'s day (0 = today); rounded so a daylight-saving shift doesn't matter. */
export function calendarDays(at: Date, now: number): number {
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
 * a new reset time, so it is not full, has no chip, doesn't raise the meter, the note, Switch by itself or the Menu dot.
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

/** Claude’s windows, with the 5-hour and week % the board keeps checking (GET /api/plan) when it has them. */
function claudeWindows(usage: UsageResult | null, plan: PlanTotals | null): UsageWindow[] {
  const p = plan?.plans.claude;
  return usageWindows(usage).map((w) => {
    const kept = w.key === "five_hour" ? p?.fiveHour : w.key === "seven_day" ? p?.week : null;
    return kept && kept.utilization !== null ? { ...w, percent: kept.utilization, resetsAt: kept.resetsAt ?? w.resetsAt } : w;
  });
}

export function claudeRows(usage: UsageResult | null, plan: PlanTotals | null): PlanRow[] {
  return [{ key: "claude", bot: "claude", name: "Claude", plan: null,
    ...columns(claudeWindows(usage, plan).map(claudeCell)) }];
}

const BOTS: NamedBot[] = ["codex", "gemini", "grok"];

/** The other AIs that report plan windows (signed in), in the server's order. */
export function otherRows(list: ProviderInfo[] | null, now = Date.now()): PlanRow[] {
  return settleRows((list ?? []).flatMap((info) => {
    if (info.id === "claude" || info.removed || !BOTS.includes(info.id as NamedBot)) return [];
    // now=0: keep the saved reset times so settleRows marks a passed window "Reset, updating" (aiWindows drops them).
    const ws = aiWindows(info, 0);
    if (!ws.length) return [];
    return [{ key: info.id, bot: info.id as NamedBot, name: info.name, plan: planName(info),
      ...columns(ws.map(aiCell)) }];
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

export function rowChips(r: PlanRow): { text: string; tone: "full" | "warn" }[] {
  const chips: { text: string; tone: "full" | "warn" }[] = [];
  const full = rowCells(r).filter((c) => c.percent >= 100);
  if (full.length === 1 && (full[0].label === "Week" || full[0].label === "5h")) chips.push({ text: `${full[0].label === "5h" ? "5-hour" : "Week"} full`, tone: "full" });
  else if (full.length) chips.push({ text: "Full", tone: "full" });
  for (const c of r.extra) if (c.percent >= 80 && c.percent < 100) chips.push({ text: `${c.label} ${Math.round(c.percent)}%`, tone: "warn" });
  return chips;
}

/** The tooltip under a meter: name, then each window ("Week: 37%, resets Sun 23:00"). */
export function meterTip(r: PlanRow, now = Date.now()): { title: string; lines: string[] } {
  const lines = rowCells(r).map((c) => {
    if (passed(c, now)) return `${c.word[0].toUpperCase()}${c.word.slice(1)}: 0%, reset, updating`;
    const w = resetWords(c.resetsAt, now);
    return `${c.word[0].toUpperCase()}${c.word.slice(1)}: ${Math.round(c.percent)}%${w ? `, ${c.percent >= 100 ? "back" : "resets"} ${w}` : ""}`;
  });
  return { title: r.name, lines };
}

/** One meter in words, for the group's aria-label: "Claude 46%". */
export function meterSays(r: PlanRow): string {
  const p = meterPercent(r);
  return `${r.name} ${p !== null && p >= 100 ? "full" : `${p ?? 0}%`}`;
}

/** The most meters the header shows; the rest fold into "+N". */
export const MAX_METERS = 6;

/** The meters to draw and how many fold into "+N" (0: no fold). Only rows with numbers get a meter. */
export function foldMeters(rows: PlanRow[], max = MAX_METERS): { shown: PlanRow[]; more: number } {
  const withNumbers = rows.filter((r) => meterPercent(r) !== null);
  return withNumbers.length > max ? { shown: withNumbers.slice(0, max), more: withNumbers.length - max } : { shown: withNumbers, more: 0 };
}

/** When Claude tickets go on (`GET /api/plan`): over every account, the time the waiting tickets say too. */
export type ClaudeWaits = Pick<PlanTotals, "fullUntil" | "credit">;

/** What waits for Claude and until when, in one sentence for the usage box and the Claude card; null while nothing does. */
export function claudeWait(p: ClaudeWaits | null | undefined, now = Date.now()): string | null {
  const when = resetWhen(p?.fullUntil ?? null, now);
  if (!when) return null;
  // On extra credit only new work waits.
  if (p?.credit) return `New Claude tickets wait until ${when}. Work already going goes on and can cost extra.`;
  return /^\d/.test(when) && !when.includes(" ") ? `Claude tickets go on at ${when}.` : `Claude tickets wait until ${when}.`;
}

/** The box's line at a limit. `plan`: the server's word on when tickets go on; without it (an older server, not loaded
 *  yet), the shown account's own reset. */
export function noteText(rows: PlanRow[], now = Date.now(), plan?: ClaudeWaits | null): string | null {
  const row = rows.find(r => r.bot === "claude");
  const cell = row && fullCell(row);
  if (plan?.fullUntil !== undefined) {
    const wait = claudeWait(plan, now);
    return wait && cell && !plan.credit ? `Claude's ${cell.word} is used up. ${wait}` : wait;
  }
  if (!cell) return null;
  const when = resetWhen(cell.resetsAt, now);
  return "Claude's " + cell.word + " is used up. Claude tickets wait" + (when ? " until " + when : "") + ".";
}

/** What the board's runs line says: "5 tickets working · 6 runs · 2 waiting · Mac kept awake". */
export function runsLine(b: { runs: number; slots: number; queued: number; agents: number; awake: boolean }, machine = "Mac"): string {
  const n = (k: number, one: string, many: string) => `${k} ${k === 1 ? one : many}`;
  const parts = b.runs === 0 && b.slots === 0 ? ["Nothing running"] : [n(b.slots, "ticket working", "tickets working"), n(b.runs, "run", "runs")];
  if (b.queued > 0) parts.push(`${b.queued} waiting`);
  if (b.agents > 0) parts.push(n(b.agents, "huddle teammate", "huddle teammates"));
  if (b.awake) parts.push(`${machine} kept awake`);
  return parts.join(" · ");
}

export function usageAlert(rows: PlanRow[]): string | null {
  const full = rows.filter(isFull);
  if (!full.length) return null;
  return `${full.map((r) => r.name).join(", ")} ${full.length === 1 ? "is" : "are"} full`;
}
