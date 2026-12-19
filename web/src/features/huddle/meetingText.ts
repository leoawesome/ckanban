// Words for a meeting called from a desk: who can come, what it costs, what each one is doing, and the answer as one
// list. Pure, tested in meetingText.test.ts.
import { clockTime } from "../usage/limitText";

interface Person { botId?: string; role?: string; name?: string; handle: string; canCome: boolean; restsTill: string | null }
/** A squad, or the teammates picked by hand, as the sheet counts it. */
export interface Group { people: Person[]; of: number; canCome: number; allAt: string | null; credit: { fiveHourPct: number } | null; creditNow: { fiveHourPct: number } | null }

const names = (hs: string[]) => {
  const n = hs.map((h) => `@${h}`);
  return n.length < 2 ? n.join("") : `${n.slice(0, -1).join(", ")} and ${n[n.length - 1]}`;
};

/** "4 can come now. @security and @qa rest till 16:00. Uses at most about 6% of your 5-hour credit." */
export function groupLine(g: Group, now = Date.now()): string {
  const parts: string[] = [];
  const rest = g.people.filter((p) => !p.canCome);
  if (!rest.length) parts.push(g.of === 1 ? "It can come now." : g.of === 2 ? "Both can come now." : `All ${g.of} can come now.`);
  else {
    parts.push(g.canCome ? `${g.canCome} can come now.` : "Nobody can come now.");
    const timed = rest.filter((p) => p.restsTill), till = new Set(timed.map((p) => clockTime(p.restsTill!, now)));
    if (timed.length && till.size === 1) parts.push(`${names(timed.map((p) => p.handle))} ${timed.length === 1 ? "rests" : "rest"} till ${[...till][0]}.`);
    else for (const p of timed) parts.push(`@${p.handle} rests till ${clockTime(p.restsTill!, now)}.`);
    const never = rest.filter((p) => !p.restsTill);
    if (never.length) parts.push(`${names(never.map((p) => p.handle))} can't come.`);
  }
  const credit = rest.length && g.canCome ? g.creditNow : g.credit;
  if (credit && credit.fiveHourPct > 0) parts.push(`Uses at most about ${Math.max(1, Math.ceil(credit.fiveHourPct))}% of your 5-hour credit.`);
  return parts.join(" ");
}

/** Teammates picked by hand at most: a meeting seats 8 with the one at the desk (the server's limit, `roster.rs`). */
export const HAND_MAX = 7;

/** The sheet's buttons: start now (with those who can), and wait for everyone. Null: not offered. */
export function groupActs(g: Group, now = Date.now()): { start: string | null; wait: string | null } {
  if (!g.of) return { start: null, wait: null };
  const all = g.canCome >= g.of;
  return {
    start: all ? (g.of === 1 ? "Start, 1 goes in" : `Start, ${g.of} go in`) : g.canCome ? `Start with ${g.canCome}` : null,
    wait: !all && g.allAt ? `Wait for all, ${clockTime(g.allAt, now)}` : null,
  };
}

/** Teammates picked by hand as one group: everyone's time is known, or nobody can say when all can come. */
export function handGroup(people: (Person & { credit?: { fiveHourPct: number } | null })[]): Group {
  const rest = people.filter((p) => !p.canCome);
  const sum = (ps: typeof people) => (ps.some((p) => p.credit) ? { fiveHourPct: ps.reduce((n, p) => n + (p.credit?.fiveHourPct ?? 0), 0) } : null);
  return {
    people, of: people.length, canCome: people.length - rest.length,
    allAt: rest.length && rest.every((p) => p.restsTill) ? rest.map((p) => p.restsTill!).sort().at(-1)! : null,
    credit: sum(people), creditNow: sum(people.filter((p) => p.canCome)),
  };
}

/** "@security and @qa rest till 16:00. The meeting went ahead without them."; null when everyone came. */
export function leftOutLine(out: { handle: string; restsTill: string | null }[] | undefined, now = Date.now()): string | null {
  if (!out?.length) return null;
  const till = new Set(out.map((p) => (p.restsTill ? clockTime(p.restsTill, now) : "")));
  const who = names(out.map((p) => p.handle));
  const why = till.size === 1 && !till.has("") ? ` ${out.length === 1 ? "rests" : "rest"} till ${[...till][0]}` : ` can't come now`;
  return `${who}${why}. The meeting went ahead without ${out.length === 1 ? "it" : "them"}.`;
}
/** The same, short, in the answer's card: "Went ahead without @security and @qa." */
export const withoutLine = (out: { handle: string }[] | undefined): string | null => (out?.length ? `Went ahead without ${names(out.map((p) => p.handle))}.` : null);

/** "The meeting found 2 things to fix", "The meeting found nothing to fix", "The meeting answered with 2 points". */
export function foundTitle(items: { level: string | null }[]): string {
  const n = items.length;
  if (!n) return "The meeting found nothing to fix";
  return items.some((i) => i.level) ? `The meeting found ${n} ${n === 1 ? "thing" : "things"} to fix` : `The meeting came back with ${n} ${n === 1 ? "point" : "points"}`;
}

/** The main button: "Fix it", "Fix both", "Fix all 5"; with some picked "Fix 2". */
export function fixLabel(total: number, picked: number | null = null): string {
  if (picked !== null) return picked ? `Fix ${picked === 1 ? "1" : picked}` : "Pick some first";
  return total === 1 ? "Fix it" : total === 2 ? "Fix both" : `Fix all ${total}`;
}

/** The message "Fix both" sends to whoever sits at the desk. */
export function fixMessage(items: { n: number; text: string }[], total: number): string {
  const what = items.length === total ? (total === 1 ? "this" : total === 2 ? "both of these" : "all of these") : items.length === 1 ? "this one" : "these";
  return `Fix ${what} from the meeting${items.length < total ? " and leave the rest" : ""}:\n${items.map((i) => `${i.n}. ${i.text}`).join("\n")}`;
}
