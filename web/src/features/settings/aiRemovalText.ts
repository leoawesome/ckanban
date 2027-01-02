// What the window that removes an AI says and sends (RemoveAi.tsx). Plain helpers, no React.
import type { AiRemoval, RemovalTeammate } from "../../lib/api/types/providers";
import type { HandoverItem } from "../../lib/api/types/huddle";
import { deskStepText, handoverNote, plural, startTakers } from "../team/teamPageText";
import { andList } from "../update/aiUpdateText";

export type Fate = "delete" | "move";

/** What the user picked so far; what isn't in it stands as the server suggests. */
export interface RemovalPicks { fate: Record<string, Fate>; takers: Record<string, string>; default: string | null }
export const NO_PICKS: RemovalPicks = { fate: {}, takers: {}, default: null };

/** How many rows of a list show before "Show 12 more". */
export const SHOWN = 5;

export const fateOf = (m: RemovalTeammate, p: RemovalPicks): Fate => p.fate[m.id] ?? m.preset;

/** The window's choices as they stand: who leaves, who takes what, who the new default is. Only those who stay may take. */
export function choices(v: AiRemoval, p: RemovalPicks) {
  const leaving = v.teammates.filter((m) => fateOf(m, p) === "delete");
  const gone = new Set(leaving.map((m) => m.id));
  const stay = (names: string[]) => names.filter((n) => !gone.has(n));
  const old = leaving.find((m) => m.default)?.default ?? null;
  const defaults = old ? stay(old.takers) : [];
  const newDefault = old ? [p.default, old.suggested].find((n) => n && defaults.includes(n)) ?? defaults[0] ?? null : null;
  const items: (HandoverItem & { desk: boolean })[] = leaving.flatMap((m) => [
    ...m.desks.map((i) => ({ ...i, desk: true })),
    ...m.jobs.map((i) => ({ ...i, desk: false })),
  ]).map((i) => ({ ...i, takers: stay(i.takers) }));
  // The ticket that stops comes first: it is the one to think about.
  items.sort((a, b) => Number(!!b.running) - Number(!!a.running));
  return { leaving, items, needsDefault: !!old, defaults, newDefault, takers: startTakers(items, p.takers, newDefault) };
}

/** What POST remove gets: every choice the window shows, said out loud. */
export function removalBody(v: AiRemoval, p: RemovalPicks) {
  const c = choices(v, p);
  return {
    version: v.version,
    teammates: Object.fromEntries(v.teammates.map((m) => [m.id, fateOf(m, p)])),
    takers: c.takers,
    ...(c.newDefault ? { default: c.newDefault } : {}),
  };
}

const quoted = (titles: string[]) => titles.length > 2 ? `${titles.length} tickets` : andList(titles.map((t) => `“${t}”`));

/** A teammate's line: what becomes of it. `warn`: a ticket it works on now stops. */
export function teammateNote(m: RemovalTeammate, fate: Fate, next: string): { text: string; warn: boolean } {
  if (fate === "delete") return { text: "Leaves the team. Old chats keep its name, marked Deleted", warn: false };
  const has = [m.desks.length && plural(m.desks.length, "open ticket"), m.jobs.length && plural(m.jobs.length, "job")].filter((x): x is string => !!x);
  const now = m.desks.filter((d) => d.running).map((d) => d.title);
  const keeps = `Keeps its instructions${has.length ? `, ${andList(has)}` : ""}`;
  return now.length ? { text: `${keeps}. ${quoted(now)} ${now.length === 1 ? "is working now and restarts" : "are working now and restart"} on ${next}`, warn: true } : { text: keeps, warn: false };
}

/** A job or ticket's line in "Who takes over their work". */
export function takeNote(i: HandoverItem & { desk: boolean }, all: HandoverItem[], who: string | null): { text: string; warn: boolean } {
  if (i.desk && i.running) {
    const now = deskStepText({ running: true, attention: i.attention });
    const board = i.boardName && all.some((x) => x.board !== i.board) ? ` · ${i.boardName}` : "";
    return { text: `${now}: it stops, then ${who ? `@${who}` : "someone"} carries on${board}`, warn: true };
  }
  return { text: handoverNote(i, all, i.desk), warn: false };
}

/** Nothing at all uses it. */
export const unused = (v: AiRemoval): boolean => !v.teammates.length && !v.tickets.length && !v.stays.length;

/** After Undo: what somebody changed meanwhile and so stays as it is; null: everything is back. */
export function undoneText(name: string, kept: number, gone: string[]): string | null {
  const left = [kept && `${plural(kept, "ticket")} ${kept === 1 ? "stays" : "stay"} with who has ${kept === 1 ? "it" : "them"} now`,
    gone.length && `${andList(gone.map((h) => `@${h}`))} ${gone.length === 1 ? "stays" : "stay"} deleted`].filter((x): x is string => !!x);
  return left.length ? `${name} is back. ${left.join(", and ")}.` : null;
}
