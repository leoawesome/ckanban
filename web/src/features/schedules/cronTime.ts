// The schedule form's "When": a choice, a time and a day in place of a cron code. Pure: no React, no api.ts.
// A code the choices can't say (lists, steps, days of the month) is "custom" and is never rewritten here.

export type TimingKind = "hourly" | "daily" | "weekdays" | "weekly" | "custom";

export interface Timing {
  kind: TimingKind;
  /** "HH:MM", as a time field has it; "" while the field is empty. Kept, unused, by hourly and custom. */
  time: string;
  /** "0" (Sunday) to "6", as in the code. Used by weekly only. */
  day: string;
}

export const TIMING_KINDS: { kind: TimingKind; label: string }[] = [
  { kind: "hourly", label: "Hourly" },
  { kind: "daily", label: "Every day" },
  { kind: "weekdays", label: "Weekdays" },
  { kind: "weekly", label: "Weekly" },
  { kind: "custom", label: "Custom" },
];

export const WEEK: { value: string; label: string }[] = [
  { value: "1", label: "Monday" }, { value: "2", label: "Tuesday" }, { value: "3", label: "Wednesday" }, { value: "4", label: "Thursday" },
  { value: "5", label: "Friday" }, { value: "6", label: "Saturday" }, { value: "0", label: "Sunday" },
];

/** Whether the choice needs a time. */
export const hasTime = (kind: TimingKind) => kind === "daily" || kind === "weekdays" || kind === "weekly";

const START = { time: "09:00", day: "1" };

export function readCron(cron: string): Timing {
  const code = cron.trim();
  if (/^0(\s+\*){4}$/.test(code)) return { kind: "hourly", ...START };
  const m = /^(\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+(\*|1-5|[0-7])$/.exec(code);
  if (!m || +m[1] > 59 || +m[2] > 23) return { kind: "custom", ...START };
  const time = `${m[2].padStart(2, "0")}:${m[1].padStart(2, "0")}`;
  if (m[3] === "*") return { kind: "daily", time, day: START.day };
  if (m[3] === "1-5") return { kind: "weekdays", time, day: START.day };
  return { kind: "weekly", time, day: m[3] === "7" ? "0" : m[3] };
}

/** The code to save, or null when there is none to write: no time yet, or a code of the user's own. */
export function writeCron({ kind, time, day }: Timing): string | null {
  if (kind === "hourly") return "0 * * * *";
  const m = /^(\d{2}):(\d{2})/.exec(time);
  if (!hasTime(kind) || !m) return null;
  return `${+m[2]} ${+m[1]} * * ${kind === "daily" ? "*" : kind === "weekdays" ? "1-5" : day}`;
}

/** Another choice: the time and the day stay, also those of a code typed under Custom (`cron`). */
export function pickTiming(now: Timing, kind: TimingKind, cron: string): Timing {
  const typed = now.kind === "custom" ? readCron(cron) : now;
  return { ...(hasTime(typed.kind) ? typed : now), kind };
}
