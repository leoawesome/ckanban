// Plain helpers for proposed-teammate cards (propose_teammate), kept apart from the components so tests can import them.
// No import from api.ts: the root typecheck (no DOM types) reaches this file through its tests.
import { AI_NAMES, MODELS, isProviderId, type ProviderId } from "../../lib/models";
import { aiOf, closestEffort, effortText, effortsFor, defaultModel, modelName, runsOnText, type RunsOn, type RunsOnAi } from "./runsOn";

/** A teammate's own fields (HuddlePreset in api.ts without where it is saved). */
export interface TeammateDraft {
  name: string;
  prompt: string;
  model: string | null;
  /** The AI and effort (a proposal may name them; the editor fills them otherwise). */
  provider?: string | null;
  effort?: string | null;
  /** Claude only: the account it runs on (null: any with usage left). */
  account?: string | null;
  mode: "tagged" | "monitor";
  lead: boolean;
  canEdit: boolean;
  workspace: "shared" | "own";
}

type Level = "global" | "board";
/** The host ticket's own session: a teammate with no AI of its own. */
const MAIN = "main";
/** TeammateProposal in api.ts. */
type Proposal = Pick<TeammateDraft, "name" | "prompt"> & Partial<TeammateDraft> & { why?: string };

/** What "Edit first" opens: the Team tab's editor, prefilled with the proposal; card: the chat card its save answers. */
export interface TeammateEditRequest {
  draft: TeammateDraft;
  isNew: boolean;
  scope: Level;
  card?: { ticketId: string; uuid: string };
}

/** A Claude model name: one of Claude's aliases or a full `claude-…` id (the server's `is_claude_model`). */
const isClaudeModel = (m: string) => (MODELS as readonly string[]).includes(m.toLowerCase()) || m.toLowerCase().startsWith("claude-");

/**
 * The AI, model and effort the proposal would save, as the server settles them (team/ai.rs `settle`): what it names
 * over the existing teammate's; a new one naming no AI gets Claude for a Claude model, else the gallery's AI
 * (`galleryAi`; null while it loads: the AI is unknown then). `@main` has none: it is the ticket's own AI. Switched to another AI without a model named: a model that AI doesn't list becomes its default, an
 * effort it doesn't offer the closest one. `ais`: GET /teammate-gallery's (null while loading: nothing is fitted).
 */
export function proposedRunsOn(p: Partial<TeammateDraft>, existing: TeammateDraft | null | undefined, ais: RunsOnAi[] | null, galleryAi: ProviderId | null): Pick<TeammateDraft, "provider" | "model" | "effort"> {
  const named = p.provider && isProviderId(p.provider) ? p.provider : null;
  const had = existing?.provider && isProviderId(existing.provider) ? existing.provider : null;
  const model = p.model !== undefined ? p.model ?? null : existing?.model ?? null;
  const claudeRuns = aiOf(ais, "claude")?.canRun ?? false;
  const provider = p.name === MAIN ? null : named ?? had ?? (model && isClaudeModel(model) && claudeRuns ? "claude" : galleryAi);
  let effort = p.effort !== undefined ? p.effort ?? null : existing?.effort ?? null;
  const ai = aiOf(ais, provider);
  if (!ai) return { provider, model, effort };
  let fitted = model;
  if (p.model === undefined && model && ai.models.length && !ai.models.some((m) => m.id === model)) fitted = defaultModel(ai)?.id ?? null;
  const offered = effortsFor(ai, fitted);
  if (p.effort === undefined && effort && offered.length && !offered.includes(effort)) effort = closestEffort(effort, offered);
  return { provider, model: fitted, effort };
}

/** The teammate the proposal would save: its fields over the existing teammate's (or the daemon's defaults for a new
 *  one), with its AI, model and effort settled (`proposedRunsOn`). */
export function proposedTeammate(p: Proposal, existing?: TeammateDraft | null, ais: RunsOnAi[] | null = null, galleryAi: ProviderId | null = null): TeammateDraft {
  const asked = p.workspace ?? existing?.workspace ?? "shared";
  const canEdit = p.canEdit ?? (p.workspace === undefined ? existing?.canEdit : undefined) ?? asked === "own";
  // As the daemon saves it: one that changes files works in its own copy.
  const workspace = canEdit ? "own" : asked;
  return {
    name: p.name,
    prompt: p.prompt,
    ...proposedRunsOn(p, existing, ais, galleryAi),
    mode: p.mode ?? existing?.mode ?? "tagged",
    lead: p.lead ?? existing?.lead ?? false,
    canEdit,
    workspace,
  };
}

const runsOf = (t: TeammateDraft): RunsOn | null => (t.provider && isProviderId(t.provider) ? { provider: t.provider, model: t.model, effort: t.effort ?? null } : null);

/** "Codex · GPT-6.3 Astra · high effort": the card's runs-on line (the AI's default model by name when none is named);
 *  null while its AI isn't known, and for @main. */
export function proposedRunsOnText(t: TeammateDraft, ais: RunsOnAi[] | null): string | null {
  const v = runsOf(t);
  return v && runsOnText(aiOf(ais, v.provider), v);
}

/** The first sentence of a prompt: the line under the handle. */
export function firstSentence(prompt: string): string {
  const t = prompt.trim();
  const m = /^(.+?[.!?])(\s|$)/s.exec(t);
  const s = (m ? m[1] : t).replace(/\s+/g, " ");
  return s.length > 140 ? `${s.slice(0, 139)}…` : s;
}

const wakes = (m: TeammateDraft["mode"]) => (m === "tagged" ? "Wakes when @mentioned" : "Gets every message");
const access = (t: Pick<TeammateDraft, "workspace" | "canEdit">) => (t.canEdit ? "changes files (own copy, hands them in)" : "reads only");

/** "Wakes when @mentioned · reads only · lead". What it runs on has its own line (`proposedRunsOnText`). */
export function teammateMeta(t: TeammateDraft): string {
  return [wakes(t.mode), access(t), t.lead && "lead"].filter(Boolean).join(" · ");
}

export interface DiffLine {
  kind: "-" | "+";
  text: string;
}

const clip = (s: string, n = 120) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** What saving the proposal changes on an existing teammate, one -/+ pair per field (the prompt: only what it adds,
 *  when it adds to the end). The AI, model and effort in words, as the Runs on sheet names them. */
export function teammateDiff(next: TeammateDraft, cur: TeammateDraft, ais: RunsOnAi[] | null = null): DiffLine[] {
  const out: DiffLine[] = [];
  const pair = (field: string, from: string, to: string) => {
    if (from !== to) out.push({ kind: "-", text: `${field}: ${from}` }, { kind: "+", text: `${field}: ${to}` });
  };
  const [was, now] = [runsOf(cur), runsOf(next)];
  if (was && now) {
    const [from, to] = [aiOf(ais, was.provider), aiOf(ais, now.provider)];
    pair("AI", AI_NAMES[was.provider], AI_NAMES[now.provider]);
    pair("model", modelName(from, was.model, was.provider), modelName(to, now.model, now.provider));
    pair("effort", effortText(from, was), effortText(to, now));
  }
  pair("mode", wakes(cur.mode), wakes(next.mode));
  pair("access", access(cur), access(next));
  pair("lead", cur.lead ? "yes" : "no", next.lead ? "yes" : "no");
  const [a, b] = [cur.prompt.trim(), next.prompt.trim()];
  if (a !== b) {
    if (b.startsWith(a)) out.push({ kind: "+", text: `prompt: …${clip(b.slice(a.length).trim())}` });
    else out.push({ kind: "-", text: `prompt: ${clip(a)}` }, { kind: "+", text: `prompt: ${clip(b)}` });
  }
  return out;
}

/** "@wa-watcher · all boards". */
export const savedText = (name: string, scope: Level | undefined) => `@${name}${scope ? ` · ${scope === "global" ? "all boards" : "this board"}` : ""}`;
