// Inbox snooze lengths and how a snooze's end reads (no browser APIs, so tests can load it).
import { timeUntil } from "./time";

/**
 * Snooze (1 day, the s key), for an hour, for a week, until I unsnooze, or until a set moment (`snoozeMorning`), which
 * a menu entry carries so that its label and the tap mean the same one. It lasts until then, whatever the ticket does; only
 * something new that is urgent, or the user acting on the ticket, ends it before (contracts/api.md, "/snooze").
 */
export type SnoozeLength = "hour" | "day" | "week" | "forever" | { until: string };

/** What still brings it back before its end. */
export const UNLESS_URGENT = ", unless something urgent comes up";

/** "Until I unsnooze" is stored as this far-off end (src/helper/attention.ts SNOOZE_FOREVER). */
export const SNOOZE_FOREVER = "9999-12-31T23:59:59.000Z";
const HOUR_MS = 3600_000;
const DAY_MS = 24 * HOUR_MS;
const HOURS = { hour: 1, day: 24, week: 7 * 24 };

export const snoozeForever = (until: string | null | undefined) => !!until && Date.parse(until) >= Date.parse("9000-01-01T00:00:00.000Z");

/** The next morning's 9:00 on this device's clock: before 5:00 the night isn't over, so that is the same day's. */
export function snoozeMorning(now = Date.now()): { until: string } {
  const d = new Date(now);
  // By calendar day, not by adding 24 hours: a day is 23 or 25 hours long when the clocks change.
  return { until: new Date(d.getFullYear(), d.getMonth(), d.getDate() + (d.getHours() < 5 ? 0 : 1), 9).toISOString() };
}

export interface SnoozeChoice { label: string; title: string; len: SnoozeLength }
/** The lengths a menu offers above "for a day". Make them when the menu is drawn: the morning's label names its end. */
export function shortSnoozes(now = Date.now()): SnoozeChoice[] {
  const morning = snoozeMorning(now);
  return [
    { label: "Snooze for an hour", title: `Hide it for an hour${UNLESS_URGENT}`, len: "hour" },
    { label: `Snooze ${snoozeWords(morning, now)}`, title: `Hide it ${snoozeWords(morning, now)}${UNLESS_URGENT}`, len: morning },
  ];
}

/** And the ones after them. */
export const longSnoozes: readonly SnoozeChoice[] = [
  { label: "Snooze for a week", title: `Hide it for a week${UNLESS_URGENT}`, len: "week" },
  { label: "Snooze until I unsnooze", title: `Hide it until you unsnooze it${UNLESS_URGENT}`, len: "forever" },
];
export const daySnooze: SnoozeChoice = { label: "Snooze for a day", title: `Hide it for a day${UNLESS_URGENT}`, len: "day" };
/** All five, for a menu of its own. */
export const allSnoozes = (now = Date.now()): SnoozeChoice[] => [...shortSnoozes(now), daySnooze, ...longSnoozes];

/** When a snooze of this length that starts now ends. */
export function snoozeUntil(len: SnoozeLength, now = Date.now()): string {
  if (len === "forever") return SNOOZE_FOREVER;
  // A menu left open past the moment it names (the computer slept): the next morning.
  if (typeof len === "object") return Date.parse(len.until) > now ? len.until : snoozeMorning(now).until;
  return new Date(now + HOURS[len] * HOUR_MS).toISOString();
}

/** What the request body says: nothing for a day, forever for no end, else hours (a part of one too). */
export function snoozeBody(len: SnoozeLength, now = Date.now()): Record<string, unknown> {
  if (len === "forever") return { forever: true };
  if (len === "day") return {};
  return { hours: typeof len === "object" ? (Date.parse(snoozeUntil(len, now)) - now) / HOUR_MS : HOURS[len] };
}

/** "Snoozed X for an hour" / "for a day" / "for a week" / "until tomorrow 9:00" / "until you unsnooze". */
export function snoozeWords(len: SnoozeLength, now = Date.now()): string {
  if (typeof len === "object") return `until ${clockDay(Date.parse(snoozeUntil(len, now)), now)}`;
  return { hour: "for an hour", day: "for a day", week: "for a week", forever: "until you unsnooze" }[len];
}

/** "tomorrow 9:00" on the day before, else "9:00 today". */
function clockDay(t: number, now: number): string {
  const d = new Date(t);
  const time = `${d.getHours()}:${String(d.getMinutes()).padStart(2, "0")}`;
  return isTomorrow(d, now) ? `tomorrow ${time}` : `${time} today`;
}

function isTomorrow(d: Date, now: number): boolean {
  const n = new Date(now);
  return d.toDateString() === new Date(n.getFullYear(), n.getMonth(), n.getDate() + 1).toDateString();
}

/** The Snoozed section's end: "until you unsnooze", "until 16 Nov" (over a day away; "until tomorrow 9:00" when that is tomorrow), else "back in 5h". */
export function snoozeEndText(until: string, now = Date.now()): string {
  if (snoozeForever(until)) return "until you unsnooze";
  const t = Date.parse(until);
  // A minute of room: the page's clock (useNow) can be half a minute behind, and a day's snooze says "back in 24h" at once.
  if (t - now > DAY_MS + 60_000) {
    // The server's clock adds the moment the request took: the nearest minute.
    const d = new Date(Math.round(t / 60_000) * 60_000);
    if (isTomorrow(d, now)) return `until ${clockDay(d.getTime(), now)}`;
    return `until ${d.getDate()} ${d.toLocaleString("en-GB", { month: "short" })}`;
  }
  return t - Date.now() >= DAY_MS - 60_000 ? "back in 24h" : `back ${timeUntil(until)}`;
}

/** What a snoozed ticket says of itself: "Snoozed · back in 24h". */
export const snoozedText = (until: string, now = Date.now()): string => `Snoozed · ${snoozeEndText(until, now)}`;

/** The request body that snoozes a ticket again until the same end (Undo); null once that end has passed. */
export function snoozeAgainBody(until: string, now = Date.now()): Record<string, unknown> | null {
  if (snoozeForever(until)) return { forever: true };
  const hours = (Date.parse(until) - now) / 3600_000;
  return hours > 0 ? { hours } : null;
}
type Snoozable = { attention?: { kind: string; label: string; since: string } | null; snoozed?: { attention: { kind: string; label: string; since: string } } | null };
/** Whether all that changed between these two is the snooze itself (switched on or off, or run out): nobody moved the card. */
export function onlySnoozed(a: Snoozable, b: Snoozable): boolean {
  if (!!a.snoozed === !!b.snoozed) return false;
  const x = a.snoozed?.attention ?? a.attention, y = b.snoozed?.attention ?? b.attention;
  return !!x && !!y && x.kind === y.kind && x.label === y.label && x.since === y.since;
}
