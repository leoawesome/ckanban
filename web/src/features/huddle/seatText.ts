// The start form's seats: who fills each seat, what it runs on now, its one warning, and the cost split by AI.
// Plain helpers (no React) so tests can import them. Who fills a seat mirrors the server's `team/seats.rs` `fill`:
// the server's `fill` (a squad's seats from GET /huddle-templates) wins; rows the form added itself use the same rule.
import { AI_NAMES, type ProviderId } from "../../lib/models";
import { aiOf, modelName, standInFor, type RunsOn, type RunsOnAi } from "../team/runsOn";

/** A seat as the form holds it (a RosterEntry's fields used here). */
export interface SeatRow {
  preset?: string;
  role?: string;
  handle?: string;
  count?: number;
  host?: boolean;
  lead?: boolean;
  teammate?: string;
  fill?: SeatFillLike | null;
}
export interface SeatFillLike { state: string; teammate?: string | null; inPlaceOf?: string | null; choices?: string[]; gallery?: string | null }
export interface TeammateLike { name: string; provider?: ProviderId | null; model: string | null; effort?: string | null; gallery?: string | null; updatedAt?: string | null; lead?: boolean }
export interface EntryLike { name: string; provider: ProviderId; model: string | null; effort: string | null; lead?: boolean }

export type SeatKind = "teammate" | "gallery" | "one-off" | "missing";

export interface Seat {
  kind: SeatKind;
  /** The @handle it joins as. */
  handle: string;
  /** The teammate that fills it (kind teammate). */
  teammate: TeammateLike | null;
  /** The gallery entry it is added from on Start (kind gallery). */
  entry: EntryLike | null;
  /** The gallery entry's name when a teammate of another name sits in its seat ("in place of Designer"). */
  inPlaceOf: string | null;
  /** Who could sit in this seat (the user's teammates made from that entry), for the swap. */
  choices: string[];
  /** What it is saved to run on (null: a missing seat). */
  saved: RunsOn | null;
  /** What it starts on: the saved AI, or the one standing in when that AI can't run. */
  now: ProviderId | null;
  /** Why the saved AI can't run (the row's one warning), else null. */
  warn: string | null;
  /** How it carries on: "Claude · Opus 5.5 for the rest of this huddle", "Waits for Codex till 14:20". */
  then: string | null;
  lead: boolean;
}

/** "Designer" from "designer", "Blast radius" from "blast-radius". */
export const entryTitle = (name: string) => {
  const s = name.replace(/[-_]+/g, " ").trim();
  return s ? s[0].toUpperCase() + s.slice(1) : name;
};

/** The user's teammates that can sit in gallery entry `entry`'s seat, edited last first (the server's `choices`). */
export function seatChoices(entry: string, teammates: TeammateLike[]): string[] {
  return teammates
    .filter((t) => t.name !== "main" && (t.gallery === entry || (t.name === entry && !t.gallery)))
    .sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""))
    .map((t) => t.name);
}

/** How long a hand-picked AI at its limit is waited for before a stand-in takes the seat (the server's rule). */
export const WAIT_MS = 30 * 60_000;

/**
 * One seat filled in. `ais`: GET /teammate-gallery's `ais`; `entries`: its `entries`; `oneOffAi`: the AI a one-off seat
 * runs on (the gallery's default); `picked`: the teammate's AI was picked by hand (waits up to 30 minutes for it).
 */
export function resolveSeat(row: SeatRow, teammates: TeammateLike[], entries: EntryLike[], ais: RunsOnAi[] | null, oneOffAi: RunsOn | null,
  clock: (iso: string) => string, now = Date.now(), picked?: (t: TeammateLike) => boolean): Seat {
  const byName = new Map(teammates.map((t) => [t.name, t]));
  const entry = row.preset ? entries.find((e) => e.name === row.preset) ?? null : null;
  const choices = entry ? seatChoices(entry.name, teammates) : row.fill?.choices ?? [];
  let teammate: TeammateLike | null = null;
  if (row.teammate && byName.has(row.teammate)) teammate = byName.get(row.teammate)!;
  else if (row.fill?.state === "teammate" && row.fill.teammate && byName.has(row.fill.teammate)) teammate = byName.get(row.fill.teammate)!;
  else if (entry && choices.length) teammate = byName.get(choices[0]) ?? null;
  else if (row.preset && byName.has(row.preset)) teammate = byName.get(row.preset)!;
  const kind: SeatKind = teammate ? "teammate" : entry ? "gallery" : !row.preset && row.role?.trim() ? "one-off" : "missing";
  const handle = row.handle?.trim() || teammate?.name || row.preset || row.role || "agent";
  const inPlaceOf = teammate && entry && teammate.name !== entry.name ? entry.name : null;
  const saved: RunsOn | null = teammate?.provider
    ? { provider: teammate.provider, model: teammate.model, effort: teammate.effort ?? null }
    : entry && kind === "gallery" ? { provider: entry.provider, model: entry.model, effort: entry.effort }
    : kind === "one-off" ? oneOffAi : null;
  const base = { kind, handle, teammate, entry: kind === "gallery" ? entry : null, inPlaceOf, choices, saved, lead: !!(row.host || row.lead || teammate?.lead || entry?.lead) };
  if (!saved) return { ...base, now: null, warn: null, then: null };
  const ai = aiOf(ais, saved.provider);
  const name = AI_NAMES[saved.provider] ?? saved.provider;
  if (!ai || ai.canRun) return { ...base, now: saved.provider, warn: null, then: null };
  const warn = ai.ready && ai.atLimit ? `${name} at its limit${ai.resetAt ? ` till ${clock(ai.resetAt)}` : ""}` : ai.why?.replace(/\.$/, "") || `${name} can't run here`;
  const back = ai.atLimit && ai.resetAt ? Date.parse(ai.resetAt) - now : Infinity;
  if (teammate && picked?.(teammate) && back <= WAIT_MS) {
    return { ...base, now: saved.provider, warn, then: `Waits for ${name} till ${clock(ai.resetAt!)}, you picked it` };
  }
  const stand = standInFor(ais, saved.provider);
  if (!stand) return { ...base, now: saved.provider, warn, then: "No other AI here can stand in: it waits" };
  // An AI that names no default model: "Claude for the rest of this huddle" (not "Claude · Claude's default").
  const standAi = aiOf(ais, stand);
  const model = standAi?.models.some((m) => m.default) ? ` · ${modelName(standAi, null, stand)}` : "";
  return { ...base, now: stand, warn, then: `${AI_NAMES[stand]}${model} for the rest of this huddle` };
}

/** Seats per AI they start on, Claude first: [{ provider: "claude", count: 4 }, { provider: "codex", count: 1 }]. */
export function costSplit(seats: { now: ProviderId | null; count?: number }[]): { provider: ProviderId; count: number }[] {
  const order: ProviderId[] = ["claude", "codex", "gemini", "grok"];
  const n = new Map<ProviderId, number>();
  for (const s of seats) if (s.now) n.set(s.now, (n.get(s.now) ?? 0) + (s.count ?? 1));
  return order.filter((p) => n.has(p)).map((provider) => ({ provider, count: n.get(provider)! }));
}

/** The dollar cap counts Claude seats only: the other AIs use their own plans. */
export const capCounts = (split: { provider: ProviderId }[]) => split.some((s) => s.provider === "claude");

/**
 * The seat window's line above the AI list: a teammate saved for every board changes everywhere, one saved for this
 * board changes here only; a gallery seat creates the teammate on this board.
 */
export function seatSheetNote(name: string, scope: "global" | "board", creating: boolean): string {
  const what = creating ? `Creates @${name} on this board with this AI.` : scope === "global" ? `Changes @${name} on every board it's used on.` : `Changes @${name} on this board.`;
  return `${what} A seat that can't run falls back by itself.`;
}
