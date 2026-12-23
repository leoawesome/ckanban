// The time bar's words and length: when a working ticket will probably be finished, or that it runs late. The times are
// worked out by the server when the run starts (runloop's finish_time.rs, a whole feature's: feature_time.rs); this only
// says which one counts now.
import { clockTime } from "../usage/limitText";

/** A run's times: its start, when 3 in 4 runs like it were done, when 9 in 10 were (late from then on), and the new
 *  guess for a late one. after: a reply shows none before that, as most are over by then. */
export interface FinishTime { from: string; by: string; late: string; guess: string; after?: string }

export interface TimeBar {
  /** How full the bar is, 0 to 1. */
  share: number;
  /** Past the late point: the bar is dashed. */
  late: boolean;
  /** "14:02": when the run started. */
  from: string;
  /** "usually done by", then `time` in bold (null: no time to name). */
  words: string;
  time: string | null;
}

interface TimedTicket {
  status: string; main?: boolean; running?: boolean;
  finishTime?: Partial<FinishTime> | null;
  familyCard?: { finish?: FinishTime[] | null; finishAll?: FinishTime | null; line?: { tone: string } | null } | null;
  stalled?: unknown; signInPause?: unknown;
}

const ms = (iso: string) => Date.parse(iso);

/** When a run is probably over, seen from now; one past its new guess could take any time. */
const ends = (t: FinishTime, now: number) =>
  now <= ms(t.by) ? ms(t.by) : now <= ms(t.late) ? ms(t.late) : now <= ms(t.guess) ? ms(t.guess) : Infinity;

/** All tasks are never done before one that runs now: while both are on time, the later of the two counts. */
function wholeFeature(whole: FinishTime, tasks: FinishTime[], now: number): FinishTime {
  if (now > ms(whole.by)) return whole;
  const by = tasks.reduce((a, t) => (ms(t.by) > ms(a) ? t.by : a), whole.by);
  return { ...whole, by };
}

/**
 * The time bar of a ticket that works now. Null: it has none and looks as it did before (no guess, a reply in its first
 * minutes), or something wins over it: the ticket needs the user (`needsYou`, a sign-in, a task that asks or failed) or
 * it has been quiet for long.
 * A feature with several tasks shows when all of them are done (`finishAll`), else its running tasks: of several, the
 * one that will be done last.
 */
export function timeBar(t: TimedTicket, now: number, needsYou = false): TimeBar | null {
  if (needsYou || t.stalled || t.signInPause) return null;
  const family = t.main && t.familyCard?.line?.tone === "work" ? t.familyCard : null;
  const tasks = family?.finish ?? [];
  const whole = family?.finishAll;
  const own = !t.main && (t.status === "in_progress" || t.running) && t.finishTime?.by ? t.finishTime as FinishTime : null;
  const all = tasks.length ? tasks : own ? [own] : [];
  if (!whole && (!all.length || all.some((x) => x.after && now < ms(x.after)))) return null;
  const f = whole ? wholeFeature(whole, tasks, now) : all.reduce((a, b) => (ends(b, now) > ends(a, now) ? b : a));
  const who = whole || !tasks.length ? "" : tasks.length > 1 ? "these tasks " : "this task ";
  const takes = !who ? "" : all.length > 1 ? "take " : "takes ";
  const bar = (words: string, time: string | null, late = false): TimeBar =>
    ({ share: 1, late, from: clockTime(f.from, now), words: who + words, time: time && clockTime(time, now) });
  if (now <= ms(f.by)) {
    const share = (now - ms(f.from)) / Math.max(1, ms(f.by) - ms(f.from));
    return { ...bar(whole ? "all tasks usually done by" : "usually done by", f.by), share: Math.min(1, Math.max(0, share)) };
  }
  if (now <= ms(f.late)) return bar(`${takes}a little longer than usual`, null);
  if (now <= ms(f.guess)) return bar(`${takes}longer than usual, now about`, f.guess, true);
  return bar(`${takes}much longer than usual`, null, true);
}

/** The bar's words in one line, for screen readers. */
export const timeText = (b: TimeBar) => (b.time ? `${b.words} ${b.time}` : b.words);
