// Words and rules for "Who starts at the desk" in the New ticket form (WhoStarts.tsx). Pure: no React, no DOM.
import type { Teammate } from "../../lib/api/types/huddle";
import type { ProviderId } from "../../lib/models";

/** Faces in the row before "All" takes the rest. */
export const ROW_DESKTOP = 6, ROW_PHONE = 4;

/** Who is picked before the user picks: the board's default teammate, else the board's AI's own one, else the first. */
export const startsFirst = (mates: Teammate[], boardAi?: ProviderId | null): Teammate | null =>
  mates.find((m) => m.isDefault) ?? mates.find((m) => m.aiOf === boardAi) ?? mates[0] ?? null;

/** The faces shown: all of them when they fit, else the first ones, with the picked one in front when it isn't among them. */
export function faceRow(mates: Teammate[], picked: Teammate | null, max: number): { shown: Teammate[]; all: boolean } {
  if (mates.length <= max) return { shown: mates, all: false };
  const first = mates.slice(0, max);
  return { shown: !picked || first.includes(picked) ? first : [picked, ...first.slice(0, max - 1)], all: true };
}

/** A sentence in pieces, so the one who starts can be bold. */
export interface Sentence { who: string; rest: string }

/**
 * What will happen when the ticket is created, for the line under the faces. `clock` writes a time as the board does.
 * `asks`: the ticket starts with questions ("Interview me first").
 */
export function startSentence(mates: Teammate[], m: Teammate, clock: (iso: string) => string, asks = false): Sentence {
  const who = `@${m.name}`;
  const at = (x: Teammate) => (x.restsTill ? ` at ${clock(x.restsTill)}` : "");
  if (m.canWork) {
    const now = asks ? " asks first, then does the work." : " starts now.";
    return { who, rest: `${now} ${mates.length === 1 ? `Add a teammate and someone can carry on when ${who} rests.` : "Others can visit or carry on later."}` };
  }
  // Not signed in, not installed, or out of credit without a time: the board says why.
  const why = m.restsTill ? "is resting and starts by itself" + at(m) + "." : `can't start yet${m.why ? `: ${m.why.replace(/\.$/, "")}` : ""}. It starts by itself once that is fixed.`;
  if (mates.some((x) => x.canWork)) return { who, rest: ` ${why} Pick someone else to start now.` };
  if (!m.restsTill || mates.length === 1) return { who, rest: ` ${why}` };
  const soonest = mates.filter((x) => x.restsTill).sort((a, b) => Date.parse(a.restsTill!) - Date.parse(b.restsTill!))[0];
  return Date.parse(soonest.restsTill!) >= Date.parse(m.restsTill)
    ? { who, rest: ` is back first,${at(m)}, and starts by itself.` }
    : { who, rest: ` starts by itself${at(m)}. @${soonest.name} is back first,${at(soonest)}.` };
}
/** "Everyone is resting." goes before the sentence when nobody can work now and all of them come back by themselves. */
export const everyoneRests = (mates: Teammate[]): boolean => mates.length > 1 && mates.every((m) => !m.canWork && !!m.restsTill);

/** The main button: what it does. */
export const startLabel = (m: Teammate | null, clock: (iso: string) => string): string =>
  !m || m.canWork ? "Create and start" : m.restsTill ? `Create, starts at ${clock(m.restsTill)}` : "Create, starts by itself";

/** The search in "All": the name, the nameplate and what it does. */
export function findMates(mates: Teammate[], q: string): Teammate[] {
  const words = q.trim().replace(/^@/, "").toLowerCase();
  return words ? mates.filter((m) => `${m.name} ${m.label} ${m.does}`.toLowerCase().includes(words)) : mates;
}

/** Where it is in the "All" list: when it is back, or why it can't work. */
export const restsText = (m: Teammate, clock: (iso: string) => string): string | undefined =>
  m.canWork ? undefined : m.restsTill ? `Resting till ${clock(m.restsTill)}` : m.why?.replace(/\.$/, "") || "Can't work now";
