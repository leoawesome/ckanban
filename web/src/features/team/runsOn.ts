// What a teammate runs on (AI, model, effort) and the rules the Runs on sheet keeps: the same as the server's
// `provider::choice` (rust/board/crates/base/src/provider/choice.rs), so a choice the server would refuse can't be picked.
// Plain helpers, no React, so tests can import them. The AI list is GET /teammate-gallery's `ais`.
import type { ProviderModel } from "../../lib/api/types/providers";
import { AI_NAMES, type ProviderId } from "../../lib/models";
import { aiModelLabel, plainModelName } from "../../lib/aiModels";

/** One AI as the sheet needs it (TeamAi in the API types). */
export interface RunsOnAi {
  id: ProviderId;
  name?: string;
  canRun: boolean;
  ready: boolean;
  why: string | null;
  atLimit: boolean;
  resetAt: string | null;
  models: ProviderModel[];
  efforts: string[];
}

/** A teammate's AI, model and effort; null model or effort: the AI's own default. */
export interface RunsOn {
  provider: ProviderId;
  model: string | null;
  effort: string | null;
}

/** Every effort name any AI uses, lowest first: the scale "closest effort" measures on (the server's EFFORT_SCALE). */
const EFFORT_SCALE = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"];

export const aiOf = (ais: RunsOnAi[] | null | undefined, id: ProviderId | null | undefined): RunsOnAi | null => (id && ais?.find((a) => a.id === id)) || null;

/** The model the AI marks as its default (null: it names none, the AI picks). */
export const defaultModel = (ai: RunsOnAi | null): ProviderModel | null => ai?.models.find((m) => m.default) ?? null;

/** The efforts offered with `model` (null: the AI's default model): a model it lists gives its own, else the AI's names. */
export function effortsFor(ai: RunsOnAi | null, model: string | null): string[] {
  if (!ai) return [];
  const m = model ? ai.models.find((x) => x.id === model) : defaultModel(ai);
  return m ? m.efforts : ai.efforts;
}

/** The effort in `offered` closest to `effort` on the scale none … ultra; a tie goes to the lower one. */
export function closestEffort(effort: string | null, offered: string[]): string | null {
  const r = effort ? EFFORT_SCALE.indexOf(effort) : -1;
  if (r < 0) return null;
  let best: { e: string; d: number; x: number } | null = null;
  for (const e of offered) {
    const x = EFFORT_SCALE.indexOf(e);
    if (x < 0) continue;
    const d = Math.abs(x - r);
    if (!best || d < best.d || (d === best.d && x < best.x)) best = { e, d, x };
  }
  return best?.e ?? null;
}

/** Switched to AI `to`: its default model and the closest effort it offers with it (the server's `switch_ai`). */
export function switchAi(to: RunsOnAi, effort: string | null): RunsOn {
  const model = defaultModel(to)?.id ?? null;
  return { provider: to.id, model, effort: closestEffort(effort, effortsFor(to, model)) };
}

/** One tap on a model (under any AI): that AI and that model; the effort stays when the model offers it, else the closest. */
export function pickModel(cur: RunsOn, to: RunsOnAi, model: string | null): RunsOn {
  const offered = effortsFor(to, model);
  const effort = cur.effort && offered.includes(cur.effort) ? cur.effort : closestEffort(cur.effort, offered);
  return { provider: to.id, model, effort };
}

/** Whether the AI takes the model (the server's `knows_model`): one it lists, or for Claude also a full `claude-…` id. */
const knowsModel = (ai: RunsOnAi, model: string): boolean =>
  ai.models.some((m) => m.id === model) || (ai.id === "claude" && model.toLowerCase().startsWith("claude-"));

/** A saved model its AI no longer lists (only once the AI lists models at all: an AI not set up lists none). */
export function goneModel(ai: RunsOnAi | null, model: string | null): boolean {
  return !!ai && !!model && ai.models.length > 0 && !knowsModel(ai, model);
}

/** Why the AI would refuse this choice (the server's `check_choice`), in its words; null when it takes it. */
export function choiceProblem(ai: RunsOnAi | null, v: RunsOn): string | null {
  const name = AI_NAMES[v.provider] ?? v.provider;
  if (v.model) {
    if (!ai?.models.length) return `${name} hasn't listed its models on this Mac yet. Leave the model on its default.`;
    if (!knowsModel(ai, v.model)) return `${name} has no model “${v.model}”. Pick one of its models.`;
  }
  if (v.effort) {
    const offered = effortsFor(ai, v.model);
    if (ai && !offered.includes(v.effort)) return `${modelName(ai, v.model)} doesn't take “${v.effort}” effort. Pick one of ${offered.join(", ")}.`;
  }
  return null;
}

/** "GPT-6.3 Astra", "Opus 5.5"; the AI's default model's name for null, else "Claude's default". */
export function modelName(ai: RunsOnAi | null, model: string | null, provider?: ProviderId): string {
  const id = provider ?? ai?.id ?? "claude";
  const m = model ?? defaultModel(ai)?.id ?? null;
  if (!m) return `${AI_NAMES[id]}'s default`;
  const label = ai?.models.find((x) => x.id === m)?.label;
  return label ? (id === "claude" ? label : plainModelName(label)) : aiModelLabel(id, m, null);
}

/** The effort in words: "high effort"; null: the model's default effort, else "default effort". */
export function effortText(ai: RunsOnAi | null, v: Pick<RunsOn, "model" | "effort">): string {
  const e = v.effort ?? (v.model ? ai?.models.find((m) => m.id === v.model) : defaultModel(ai))?.defaultEffort ?? null;
  return e ? `${e} effort` : "default effort";
}

/** "Codex · GPT-6.3 Astra · high effort": what the Runs on card and lists say. A gone model names the one used instead. */
export function runsOnText(ai: RunsOnAi | null, v: RunsOn, short = false): string {
  const shown = goneModel(ai, v.model) ? null : v.model;
  // An AI that names no default model: "default model" (not "Claude · Claude's default").
  const model = shown ?? defaultModel(ai)?.id ?? null;
  const parts = [AI_NAMES[v.provider] ?? v.provider, model ? modelName(ai, model, v.provider) : "default model", short ? (v.effort ?? null) : effortText(ai, { model: shown, effort: v.effort })];
  return parts.filter(Boolean).join(" · ");
}

/** The AI's state in the sheet. `installed`/`signedIn`: its GET /api/providers entry, to tell "not installed" from
 *  "not signed in" (the gallery gives only `why`). `clock` formats the reset time ("14:20"). */
export function aiStateText(ai: RunsOnAi, p: { installed?: boolean; signedIn?: boolean | null } | null, clock: (iso: string) => string):
  { tone: "ok" | "warn" | "off"; label: string } {
  if (ai.canRun) return { tone: "ok", label: "Signed in" };
  if (ai.ready && ai.atLimit) return { tone: "warn", label: ai.resetAt ? `At limit till ${clock(ai.resetAt)}` : "At its usage limit" };
  if (p && !p.installed) return { tone: "off", label: "Not installed" };
  if (p?.signedIn === false) return { tone: "warn", label: "Not signed in" };
  return { tone: "off", label: ai.why?.replace(/\.$/, "") || "Can't run here" };
}

/** What happens in a huddle when the teammate's AI can't run, or its model is gone; null when all is well. */
export function runsOnWarning(ai: RunsOnAi | null, v: RunsOn, standIn: string | null, clock: (iso: string) => string): string | null {
  const name = AI_NAMES[v.provider] ?? v.provider;
  if (ai && !ai.canRun) {
    const why = ai.ready && ai.atLimit ? `${name} is at its usage limit${ai.resetAt ? ` till ${clock(ai.resetAt)}` : ""}.` : ai.why || `${name} can't run here.`;
    return `${why} ${standIn ? `In a huddle it runs on ${standIn} for the rest of that huddle.` : "No other AI here can stand in."}`;
  }
  if (goneModel(ai, v.model)) {
    const used = modelName(ai, null, v.provider);
    return `${modelName(ai, v.model, v.provider)} is gone, runs on ${used} until you pick one.`;
  }
  return null;
}

/** Who stands in for `ai` in a huddle: the first other AI that can run (the server's `stand_in` without the board's
 *  huddle setting, which the gallery's standIn already applies for its default AI). */
export function standInFor(ais: RunsOnAi[] | null | undefined, ai: ProviderId): ProviderId | null {
  return ais?.find((a) => a.id !== ai && a.canRun)?.id ?? null;
}

/** An account as the choice needs it (GET /api/claude-signin/accounts: id and "A"/"B"). */
export interface AccountName {
  id: string;
  name: string;
}

/** A teammate as the sheet lists it (the fields of a HuddlePreset it needs; not imported here, so tests stay DOM-free). */
export interface TeammateOption {
  name: string;
  provider?: ProviderId | null;
  model: string | null;
  effort?: string | null;
  about?: string;
}

/** "A" for "default"; the id itself when the list doesn't have it (an account removed since). */
export const accountName = (id: string, accounts: AccountName[] | null | undefined) => accounts?.find((a) => a.id === id)?.name ?? id;

/** The teammate's own AI, model and effort (a teammate with no AI set runs on Claude). */
export const teammateRuns = (t: Pick<TeammateOption, "provider" | "model" | "effort">): RunsOn =>
  ({ provider: t.provider ?? "claude", model: t.model ?? null, effort: t.effort ?? null });

/** Account words show only with two or more Claude accounts. */
export const severalAccounts = (accounts: AccountName[] | null | undefined): accounts is AccountName[] => (accounts?.length ?? 0) > 1;

/** The teammate's account on its Runs on row: "only B"; null with one account or when it takes any with usage left. */
export function teammateAccountWords(account: string | null | undefined, accounts: AccountName[] | null | undefined): string | null {
  return account && severalAccounts(accounts) ? `only ${accountName(account, accounts)}` : null;
}

/**
 * The line under a teammate's account choice: what happens when the picked account runs out, and (when it isn't the
 * account Chrome's extension is paired with) that it can't use Claude in Chrome there. null for "Any with usage left".
 * "If B runs out, @reviewer waits when B is back within 30 minutes, else moves to A with one note. On B it can't use Claude in Chrome."
 */
export function teammateAccountHint(handle: string, account: string | null, accounts: AccountName[] | null | undefined, chrome: string | null | undefined): string | null {
  if (!account || !severalAccounts(accounts)) return null;
  const name = accountName(account, accounts);
  const others = accounts.filter((a) => a.id !== account);
  const other = others.length === 1 ? others[0].name : "another account";
  const who = handle ? `@${handle}` : "it";
  const run = `If ${name} runs out, ${who} waits when ${name} is back within 30 minutes, else moves to ${other} with one note.`;
  return chrome && chrome !== account ? `${run} On ${name} it can't use Claude in Chrome.` : run;
}
