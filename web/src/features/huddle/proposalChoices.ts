import { handleName } from "../../lib/handleName";
import { aiOf, closestEffort, defaultModel, effortsFor, goneModel, type RunsOn, type RunsOnAi } from "../team/runsOn";

type Board = Parameters<typeof import("../../lib/models").resolveRun>[1];

// Mirrors team::ai::run_on. A retired model falls back to the AI default, not the board model.
export function effortLevels(gallery: { ais: RunsOnAi[]; board?: Board } | null, runs: RunsOn | null) {
  const ai = aiOf(gallery?.ais, runs?.provider);
  const board = gallery?.board;
  const provider = runs?.provider;
  const boardModel = provider && provider !== "claude" ? board?.[`${provider}Model`] : board?.model;
  const boardEffort = provider && provider !== "claude" ? board?.[`${provider}Effort`] : null;
  const id = goneModel(ai, runs?.model ?? null) ? null : runs?.model || boardModel || null;
  const model = id ? ai?.models.find(m => m.id === id) : defaultModel(ai);
  const levels = effortsFor(ai, id);
  const usual = runs?.effort || boardEffort || model?.defaultEffort || "";
  const saved = levels.length && !levels.includes(usual) ? closestEffort(usual, levels) ?? "" : usual;
  return { saved, levels, ai: ai?.name, model: model?.id ?? id };
}

interface Person { name: string; label?: string | null; role?: string; does?: string | null; about?: string }
export const roleText = (p: Person) => p.label || p.role || p.does || p.about || handleName(p.name);

// Limit the rendered list even on boards with a large team.
export function matches<T extends Person>(presets: T[], excluded: Set<string>, query: string, limit: number) {
  const needle = query.trim().toLowerCase();
  const found = [];
  for (const p of presets) {
    if (excluded.has(p.name)) continue;
    if ([`@${p.name}`, roleText(p), p.does, p.about, p.role].some(s => s?.toLowerCase().includes(needle))) found.push(p);
    if (found.length === limit) break;
  }
  return found;
}

type SeatOptions = { host?: boolean; lead?: boolean; mode?: "monitor" | "tagged" };

export function seatRules(row: SeatOptions, preset?: SeatOptions) {
  const lead = row.host || (row.lead ?? preset?.lead);
  // Explicit leads monitor by default. An automatically appointed squad host keeps the preset mode.
  const mode = row.mode ?? (row.host || row.lead ? "monitor" : preset?.mode ?? (lead ? "monitor" : "tagged"));
  return { lead, mode };
}

export function hostIndex(rows: { host?: boolean; lead?: boolean }[], squad: boolean, ownerHosts?: boolean) {
  const explicit = rows.findIndex(r => r.host);
  return explicit >= 0 || !squad || ownerHosts ? explicit : rows.findIndex(r => r.lead);
}
