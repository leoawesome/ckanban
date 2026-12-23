// Words and rules for "Who starts at the desk" in the New ticket form (WhoStarts.tsx). Pure: no React, no DOM.
import type { Teammate } from "../../lib/api/types/huddle";
import type { ProviderId } from "../../lib/models";

/** Faces in the row before "All" takes the rest. */
export const ROW_DESKTOP = 6, ROW_PHONE = 4;

/** Only the saved default starts by default. */
export const boardStarter = (mates: Teammate[], boardAi?: ProviderId | null): Teammate | null =>
  mates.find((m) => m.isDefault) ?? null;

/** Only pre-registry boards used the first face when there was no default. */
export const startsFirst = (mates: Teammate[], boardAi?: ProviderId | null): Teammate | null =>
  boardStarter(mates, boardAi) ?? (mates.some(m => m.botId || m.handle) ? null : mates[0] ?? null);

/** Keep the starting default fixed. A choice from All is named below the row without moving any face. */
export function faceRow(mates: Teammate[], first: Teammate | null, max: number): { shown: Teammate[]; all: boolean } {
  const rest = mates.filter((m) => m !== first);
  const builtIns = rest.filter((m) => m.aiOf).sort((a, b) => a.aiOf!.localeCompare(b.aiOf!));
  const ordered = [...(first ? [first] : []), ...builtIns, ...rest.filter((m) => !m.aiOf)];
  return { shown: ordered.slice(0, max), all: mates.length > max };
}

/** What comes before the work: nothing, questions, reading the pasted link, or looking at the picture. */
export type Asks = boolean | "link" | "picture";

/** What a ticket from a link or a picture alone starts with. `words`: the description says what the user wants, which is the go-ahead. */
export const readsThen = (words: boolean) => (words ? "names the ticket and does what you wrote." : "names the ticket and suggests what to do.");

/** A sentence in pieces, so the one who starts can be bold. */
export interface Sentence { who: string; rest: string }

/**
 * What will happen when the ticket is created, for the line under the faces. `clock` writes a time as the board does.
 * `asks`: the ticket starts with questions ("Interview me first"); "link" / "picture": it reads the pasted link or looks at the picture first.
 * `words`: the description beside the link or picture says what to do, so it doesn't wait for a pick.
 */
export function startSentence(mates: Teammate[], m: Teammate, clock: (iso: string) => string, asks: Asks = false, words = false): Sentence {
  const who = `@${m.handle ?? m.name}`;
  const at = (x: Teammate) => (x.restsTill ? ` at ${clock(x.restsTill)}` : "");
  if (m.canWork) {
    const then = words ? "then does what you wrote." : "then waits for your pick.";
    const now = asks === "link" ? ` reads it first, ${then}` : asks === "picture" ? ` looks at it first, ${then}` : asks ? " asks first, then does the work." : " starts now.";
    return { who, rest: `${now} ${mates.length === 1 ? `Add a teammate and someone can carry on when ${who} rests.` : "Others can visit or carry on later."}` };
  }
  // Not signed in, not installed, or out of credit without a time: the board says why.
  const why = m.restsTill ? "is resting and starts by itself" + at(m) + "." : `can't start yet${m.why ? `: ${m.why.replace(/\.$/, "")}` : ""}. It starts by itself once that is fixed.`;
  if (mates.some((x) => x.canWork)) return { who, rest: ` ${why} Pick someone else to start now.` };
  if (!m.restsTill || mates.length === 1) return { who, rest: ` ${why}` };
  const soonest = mates.filter((x) => x.restsTill).sort((a, b) => Date.parse(a.restsTill!) - Date.parse(b.restsTill!))[0];
  return Date.parse(soonest.restsTill!) >= Date.parse(m.restsTill)
    ? { who, rest: ` is back first,${at(m)}, and starts by itself.` }
    : { who, rest: ` starts by itself${at(m)}. @${soonest.handle ?? soonest.name} is back first,${at(soonest)}.` };
}
/** "Everyone is resting." goes before the sentence when nobody can work now and all of them come back by themselves. */
export const everyoneRests = (mates: Teammate[]): boolean => mates.length > 1 && mates.every((m) => !m.canWork && !!m.restsTill);

/** The main button: what it does. */
export const startLabel = (m: Teammate | null, clock: (iso: string) => string, asks: Asks): string => {
  if (!m) return "Create and start";
  if (m.canWork) return asks === "link" ? `Read it with @${m.handle ?? m.name}` : asks === "picture" ? `Look with @${m.handle ?? m.name}` : asks ? `Ask @${m.handle ?? m.name}` : `Start with @${m.handle ?? m.name}`;
  return m.restsTill ? `@${m.handle ?? m.name} starts at ${clock(m.restsTill)}` : `Wait for @${m.handle ?? m.name}`;
};

/** The search in "All": the name, the nameplate and what it does. */
export function findMates(mates: Teammate[], q: string): Teammate[] {
  const words = q.trim().replace(/^@/, "").toLowerCase();
  return words ? mates.filter((m) => `${m.handle ?? m.name} ${m.label} ${m.does}`.toLowerCase().includes(words)) : mates;
}

/** Where it is in the "All" list: when it is back, or why it can't work. */
export const restsText = (m: Teammate, clock: (iso: string) => string): string | undefined =>
  m.canWork ? undefined : m.restsTill ? `Resting till ${clock(m.restsTill)}` : m.why?.replace(/\.$/, "") || "Can't work now";
