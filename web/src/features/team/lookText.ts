// Look around in words: its settings, the line under its name, and its activity by day. No React, so tests can import it.
import { sentTime } from "../../lib/time";

export type Mode = "act" | "suggest";
export interface LookSettings {
  mode: Mode;
  cadence: string;
  when: string;
  where: string;
  instructions: string;
}
export interface Look extends LookSettings {
  enabled: boolean;
  /** When the next round starts; null while it is off or can't run. */
  next?: string | null;
  running?: boolean;
  /** Why it can't run although it is on. */
  problem?: string | null;
}
/** A ticket’s latest update with its total cost and actions, or a round without a ticket. */
export interface LookRow {
  at: string;
  kind: "did" | "finished" | "nothing" | "skipped" | "stuck" | "error" | "suggested";
  title: string;
  text?: string;
  /** What it sent, paid, deleted or published. */
  acted?: string[];
  costUsd?: number;
  /** What the row opens. */
  board?: string;
  ticket?: string;
}

export const EVERY: [string, string][] = [["30m", "30 minutes"], ["1h", "Hour"], ["2h", "2 hours"], ["4h", "4 hours"], ["day", "Day at 8:00"]];
export const whenChoices = (cadence: string): [string, string][] =>
  cadence === "day" ? [["work", "Weekdays"], ["all", "Every day"]] : [["work", "Weekdays, 8:00 to 20:00"], ["all", "Day and night"]];
export const MODES: [Mode, string, string, string][] = [
  ["act", "Decide and do", "Starts and finishes work by itself",
    "It never asks first, also before it sends, pays, deletes or publishes. It tells you when it is stuck or important work is finished."],
  ["suggest", "Only suggest", "Lists up to 5 ideas for you", "It changes nothing. You decide which ideas become tickets."],
];

/** The line under "Look around": "Decides and does · Every hour · Next 11:00". */
export function lookLine(l: Look): string {
  if (!l.enabled) return "Off";
  const every = EVERY.find(([v]) => v === l.cadence)?.[1] ?? "";
  return [
    l.mode === "act" ? "Decides and does" : "Only suggests",
    `Every ${every.toLowerCase()}`,
    l.running ? "Looking around…" : l.problem ?? (l.next && `Next ${sentTime(l.next).text}`),
  ].filter(Boolean).join(" · ");
}

/** What a round did in one line, with what it cost. */
export function rowText(r: LookRow): string {
  const cost = r.costUsd ? `$${r.costUsd.toFixed(2)}` : r.kind === "skipped" ? "No AI used." : "";
  return [r.text, cost].filter(Boolean).join(" ");
}

export const clockOf = (iso: string) => {
  const d = new Date(iso);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};

/** Rows, newest first, under the day they happened on: "Today", "Yesterday", "Monday 9 November 2026". */
export function byDay(rows: LookRow[], now = new Date()): { day: string; rows: LookRow[] }[] {
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  const out: { day: string; rows: LookRow[] }[] = [];
  for (const r of rows) {
    const d = new Date(r.at);
    const day = d.toDateString() === now.toDateString() ? "Today" : d.toDateString() === yesterday.toDateString() ? "Yesterday" : sentTime(r.at, now).title.split(",")[0];
    const last = out.at(-1);
    if (last?.day === day) last.rows.push(r);
    else out.push({ day, rows: [r] });
  }
  return out;
}
