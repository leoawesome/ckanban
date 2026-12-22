// Models and efforts the pickers offer, the kinds of task in the board's "Who does tasks" table and how model names
// read to people. Keep it free of browser imports.
import type { ProviderModel } from "./api/types/providers";
import type { TicketKind } from "../features/family/family";

/** Claude's model aliases until Claude Code's own list is known (`setClaudeModels`). An alias always means the newest version. */
const MODELS = ["opus", "fable", "sonnet", "haiku"];
export const EFFORTS = ["low", "medium", "high", "xhigh", "max"];

/** Every AI id the server knows for the ticket and board field `provider` (GET /api/providers lists them all, in this
 * order): Claude, Codex, Gemini (Google's agy) and Grok. Each has a bot (name and face, avatarLook.ts BOT_NAMES). The
 * screens list the AIs from GET /api/providers, so a later AI needs only its id here, its name and its bot look. */
export type ProviderId = "claude" | "codex" | "gemini" | "grok";
/** Kept for code written before the UI knew every AI. */
export type AiId = ProviderId;
export const PROVIDERS: ProviderId[] = ["claude", "codex", "gemini", "grok"];
/** The AI as people say it, before the user renames its bot. */
export const AI_NAMES: Record<ProviderId, string> = { claude: "Claude", codex: "Codex", gemini: "Gemini", grok: "Grok" };
export const isProviderId = (v: unknown): v is ProviderId => typeof v === "string" && (PROVIDERS as string[]).includes(v);

export interface ModelPick {
  /** Older rows only: a model or effort saved per kind. Saved as "" now and read as the teammate's own. */
  model: string;
  effort: string;
  /** The AI the row's teammate runs on, saved so an older version reads the row. Alone (older rows) it picks that AI's
   *  own teammate. */
  provider?: ProviderId | "";
  /** Who does this kind of task; missing: whoever is at the ticket's desk ("Follow the ticket"). */
  teammate?: string;
  /** One effort step below (-1) or above (1) the teammate's own; missing: the teammate's. */
  effortStep?: -1 | 1;
  /** A board row that says "Follow the ticket" while all boards name someone. */
  copy?: boolean;
}

/** Board setting "Who does tasks" (contracts/api.md): only the kinds the user changed. */
export type TaskModels = Partial<Record<TicketKind, ModelPick>>;

/** The rows of the "Who does tasks" table, one per kind. */
export const TASK_ROWS: { kind: TicketKind; label: string; what: string }[] = [
  { kind: "explore", label: "Research", what: "Finds files and facts" },
  { kind: "design", label: "Design", what: "Creates layouts and mockups" },
  { kind: "build", label: "Build", what: "Writes the code" },
  { kind: "fix", label: "Fix", what: "Repairs what a check found" },
  { kind: "test", label: "Test", what: "Tries it in the app or browser" },
  { kind: "review", label: "Review", what: "Checks the work, changes nothing" },
  { kind: "with_you", label: "Steps with you", what: "Phone tests, logins" },
  { kind: "group", label: "Group", what: "Keeps a set of tasks together" },
  { kind: "round", label: "Testing round", what: "Runs a round of tests and fixes" },
];

/** Version each alias means in Claude Code 2.1.322, for labels until Claude Code's own list is known. */
export const KNOWN_VERSIONS: Record<string, string> = { opus: "5.5", fable: "5.2", sonnet: "5.5", haiku: "5.5" };

/** "claude-fable-5-2[1m]" → ["fable", "5.2"]; "claude-haiku-4-5-20251001" → ["haiku", "4.5"]; null without a version. */
export function familyVersion(id: string | null | undefined): [string, string] | null {
  if (!id) return null;
  const m = /claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?=$|[-[])/i.exec(id.trim());
  return m ? [m[1].toLowerCase(), m[3] ? `${m[2]}.${m[3]}` : m[2]] : null;
}

/** Larger of two "5.2"-style versions. */
export function newerVersion(a: string, b: string): boolean {
  const x = a.split(".").map(Number);
  const y = b.split(".").map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
  }
  return false;
}

type ListedModel = Pick<ProviderModel, "id" | "label" | "resolved" | "older">;
/** Claude's models as Claude Code lists them (GET /api/providers, kept by useProviders); empty until it has. */
let listed: ListedModel[] = [];
/** The server's stand-in names (no `resolved`) are not Claude Code's own list. */
export function setClaudeModels(models: ListedModel[] | null | undefined): void {
  listed = (models ?? []).filter((m) => m.resolved);
}
const listedModel = (id: string): ListedModel | undefined => {
  const m = id.trim().toLowerCase();
  return listed.find((x) => x.id === m) ?? listed.find((x) => x.id === m.replace(/\[1m\]$/, ""));
};
const aliases = (): string[] => listed.length ? listed.filter((m) => !m.id.startsWith("claude-")).map((m) => m.id) : MODELS;

/** A Claude model's name: an alias or a full `claude-…` id. */
export const isClaudeModel = (m: string): boolean =>
  MODELS.includes(m.toLowerCase()) || !!listedModel(m) || m.toLowerCase().startsWith("claude-");

/** Versions the board learned from real runs (family → "5.2"); the UI fills it from /api/claude/defaults. */
let learned: Record<string, string> = {};
/** When each family's current version was first seen in a run (family → ISO time), from /api/claude/defaults. */
let learnedSince: Record<string, string> = {};
export function setLearnedVersions(v: Record<string, string> | null | undefined, since?: Record<string, string> | null): void {
  learned = v ?? {};
  learnedSince = since ?? {};
}

/** Which version an alias means today: from Claude Code's list, else learned from runs, else the built-in table, else null. */
export function aliasVersion(alias: string): string | null {
  const a = alias.toLowerCase();
  return familyVersion(listed.find((m) => m.id === a)?.resolved)?.[1] ?? learned[a] ?? KNOWN_VERSIONS[a] ?? null;
}

const cap = (s: string) => s[0].toUpperCase() + s.slice(1).toLowerCase();

/** A bare alias ("fable", "opus[1m]") as its family name, or null for anything else. */
function aliasOf(m: string): string | null {
  const x = /^(opus|sonnet|haiku|fable)(\[1m\])?$/i.exec(m.trim());
  if (x) return x[1].toLowerCase();
  const own = listedModel(m);
  return own && !own.id.startsWith("claude-") ? own.id : null;
}

/** Picker label: the name Claude Code gives ("Fable 5.2"); a full id it doesn't list as it is. */
export function pickerLabel(m: string): string {
  return aliasLabel(m) ?? listedModel(m)?.label ?? m;
}

/** An alias as people say it today ("Fable 5.2"), or null when m isn't a bare alias. */
export function aliasLabel(m: string | null | undefined): string | null {
  const a = m ? aliasOf(m) : null;
  if (!a) return null;
  const own = listedModel(m!);
  if (own) return own.label;
  const v = aliasVersion(a);
  return v ? `${cap(a)} ${v}` : cap(a);
}

/** Picker options for a model Select: Claude Code's current models, its older ones (`older`: Select folds them), then a
 *  saved custom id so it stays shown. */
export function modelOptions(current?: string | null): { value: string; label: string; older?: boolean }[] {
  const all = listed.length ? listed.map((m) => ({ value: m.id, label: m.label, ...(m.older ? { older: true } : {}) })) : MODELS.map((m) => ({ value: m, label: pickerLabel(m) }));
  return current && !all.some((o) => o.value === current) ? [...all, { value: current, label: current }] : all;
}

/** What Claude Code uses when nothing picks a model or effort (GET /api/claude/defaults, worked out on the server):
 *  its model, the effort with no model picked, and the effort per model name. A model missing in `efforts` is one the
 *  board can't tell for. */
export interface ClaudeDefaults {
  model: string | null;
  effort?: string | null;
  efforts?: Record<string, string>;
}

/** The effort a Claude run on `model` uses when nobody picked one; null: the board can't tell. */
export function claudeDefaultEffort(claude: ClaudeDefaults | null | undefined, model?: string | null): string | null {
  if (!model || model === claude?.model) return claude?.effort ?? null;
  const id = model.trim().toLowerCase().replace(/\[1m\]$/, "");
  const v = familyVersion(id);
  return claude?.efforts?.[id] ?? (v && claude?.efforts?.[`claude-${v[0]}-${v[1].replace(".", "-")}`]) ?? null;
}

/** What a ticket's runs use: its model, effort level (null: Claude Code's default) and whether ultracode is on. */
export interface RunPick {
  model: string | null;
  effort: string | null;
  ultracode: boolean;
}

/** Mirror runloop/prompt.rs. The desk teammate fills missing fields before board defaults.
 * Main tickets have no model of their own kind: the desk teammate's own model decides. */
export function resolveRun(
  t: { provider?: ProviderId | null; model?: string | null; effort?: string | null; ultracode?: boolean | null; main?: boolean | null },
  p: ({ model?: string | null; effort?: string | null; ultracode?: boolean | null }
    & Partial<Record<`${Exclude<ProviderId, "claude">}${"Model" | "Effort"}`, string | null>>) | null | undefined,
  claude?: ClaudeDefaults | null,
  models?: ProviderModel[],
  mate?: { model: string | null; effort: string | null; custom: boolean },
): RunPick {
  const ai = t.provider;
  if (ai && ai !== "claude") {
    const model = t.model || mate?.model || p?.[`${ai}Model`] || models?.find(m => m.default)?.id || null;
    const effort = t.effort || mate?.effort || p?.[`${ai}Effort`] || models?.find(m => m.id === model)?.defaultEffort || null;
    return { model, effort, ultracode: false };
  }
  const level = (e: string | null | undefined) => (e === "ultracode" ? "xhigh" : e || null);
  const legacy = (e: string | null | undefined) => (e === "ultracode" ? true : undefined);
  const model = t.model || mate?.model || p?.model || null;
  return {
    model: model ?? claude?.model ?? null,
    effort: level(t.effort) ?? level(mate?.effort) ?? level(p?.effort) ?? claudeDefaultEffort(claude, model),
    ultracode: t.ultracode ?? legacy(t.effort) ?? p?.ultracode ?? legacy(p?.effort) ?? false,
  };
}

/** "Opus", "Sonnet 5.5"…: the model as people say it. */
export function modelLabel(m: string | null | undefined): string {
  if (!m) return "Default model";
  // An alias ("fable") means the newest version: say which one it is today.
  const alias = aliasLabel(m);
  if (alias) return alias;
  const own = listedModel(m) ?? listed.find((o) => o.resolved === m);
  if (own) return own.label;
  const x = /(opus|sonnet|haiku|fable)(?:[-\s]?(\d+)[-.](\d+))?/i.exec(m);
  if (!x) return m;
  const name = x[1][0].toUpperCase() + x[1].slice(1).toLowerCase();
  return x[2] ? `${name} ${x[2]}.${x[3]}` : name;
}

/** "Opus 5.5 · medium", "Fable 5.2 · xhigh · ultracode": what a ticket runs on (see resolveRun). */
export function runText(r: RunPick, label = modelLabel(r.model)): string {
  return [label, r.effort ?? "default effort", r.ultracode ? "ultracode" : null].filter(Boolean).join(" · ");
}

/** A run on a version that arrived this recently is marked "new version" (the first runs after Claude switched). */
export const NEW_VERSION_DAYS = 7;

/** What the board says about a pinned model: "old" when a newer version of its family is out, "gone" once Claude said it doesn't exist. */
export interface ModelWarning {
  level: "old" | "gone";
  /** The pinned id, e.g. "claude-sonnet-4-6". */
  model: string;
  /** The family alias to switch to ("sonnet"), or null when no picker offers it. */
  family: string | null;
  /** One plain line for the card's hover and the ticket. */
  text: string;
}

/**
 * The warning for a ticket's or schedule's model. `gone`: the model id a run last asked for and Claude said doesn't
 * exist (Ticket.modelGone); it counts only while the model still names it. Aliases ("sonnet") always mean the newest
 * version, so they never warn.
 */
export function modelWarning(model: string | null | undefined, gone?: string | null): ModelWarning | null {
  const m = model?.trim();
  if (!m || aliasOf(m)) return null;
  const fv = familyVersion(m);
  const fam = fv?.[0] ?? /(opus|sonnet|haiku|fable)/i.exec(m)?.[1]?.toLowerCase() ?? null;
  const family = fam && aliases().includes(fam) ? fam : null;
  if (gone && gone === m) {
    return { level: "gone", model: m, family, text: `Claude no longer offers ${m}, so runs on it fail.${family ? ` Switch to ${family} to use the newest ${cap(family)}.` : ""}` };
  }
  const newest = fv ? aliasVersion(fv[0]) : null;
  if (fv && newest && newerVersion(newest, fv[1])) {
    return { level: "old", model: m, family, text: `${modelLabel(m)} is older than ${cap(fv[0])} ${newest}. Claude may stop offering it.${family ? ` Switch to ${family} to always use the newest.` : ""}` };
  }
  return null;
}

/** The version a run really used ("Sonnet 5.5"), and whether it arrived in the last NEW_VERSION_DAYS days. */
export function usedVersion(id: string | null | undefined, now = Date.now()): { label: string; isNew: boolean; since: string | null } | null {
  if (!id) return null;
  const fv = familyVersion(id);
  if (!fv) return { label: modelLabel(id), isNew: false, since: null };
  const since = learnedSince[fv[0]] ?? null;
  const current = aliasVersion(fv[0]) === fv[1];
  const isNew = current && !!since && now - Date.parse(since) < NEW_VERSION_DAYS * 86_400_000;
  return { label: `${cap(fv[0])} ${fv[1]}`, isNew, since: isNew ? since : null };
}
