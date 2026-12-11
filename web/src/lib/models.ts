// Models and efforts the pickers offer, the board's Task models table and how model names read to people.
// Shared by the server (main-ticket.ts, prompts.ts) and the UI: keep it free of browser or server imports.
import type { TicketKind } from "../features/family/family";

/** Model aliases in every picker. An alias always means Claude Code's newest version of that model. */
export const MODELS = ["opus", "fable", "sonnet", "haiku"];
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
  model: string;
  effort: string;
  /** A Task models row's AI; missing or "": the ticket's (model and effort are then Claude's names). A row that picks
   *  another AI holds that AI's names, "" for the board's model and effort for it (codexModel, geminiModel...). */
  provider?: ProviderId | "";
}

/** Board setting "Task models": only the kinds the user changed (see taskModel). */
export type TaskModels = Partial<Record<TicketKind, ModelPick>>;

/** Model and effort a tool ticket gets from its kind when the board's table and create_ticket leave them out. */
export const KIND_DEFAULTS: Record<TicketKind, ModelPick> = {
  explore: { model: "sonnet", effort: "medium" },
  build: { model: "opus", effort: "medium" },
  fix: { model: "opus", effort: "medium" },
  test: { model: "opus", effort: "medium" },
  review: { model: "fable", effort: "high" },
  with_you: { model: "sonnet", effort: "medium" },
  group: { model: "sonnet", effort: "low" },
  round: { model: "sonnet", effort: "low" },
};

/** The rows of the Task models table; a row sets every kind it lists. */
export const TASK_ROWS: { label: string; what: string; kinds: TicketKind[] }[] = [
  { label: "Explore", what: "Finds files and facts", kinds: ["explore"] },
  { label: "Build and fix", what: "Writes code and tests", kinds: ["build", "fix"] },
  { label: "Test", what: "Tries it in the app or browser", kinds: ["test"] },
  { label: "Review", what: "Independent check, read only", kinds: ["review"] },
  { label: "Steps with you", what: "Phone tests, logins", kinds: ["with_you"] },
  { label: "Grouping", what: "Bookkeeping only", kinds: ["group", "round"] },
];

const validPick = (p: unknown): p is ModelPick =>
  !!p && typeof (p as ModelPick).model === "string" && !!(p as ModelPick).model && typeof (p as ModelPick).effort === "string" && !!(p as ModelPick).effort;

/** The Claude model and effort a kind of tool ticket gets on a board: its Task models override, else the default.
 *  A row that picks another AI isn't Claude's override (as the server's `kind_defaults`). */
export function taskModel(kind: TicketKind, overrides?: TaskModels | null): ModelPick {
  const o = overrides?.[kind];
  return validPick(o) && (!o.provider || o.provider === "claude") ? { model: o.model, effort: o.effort } : KIND_DEFAULTS[kind];
}

/** The kinds' models in a line for prompts: "explore, with_you: sonnet at medium; build, fix, test: opus at medium; …".
 *  A row that picks an AI names it ("review: Codex gpt-6.2-sol at high"), as the server's `task_models_text`. */
export function taskModelsText(overrides?: TaskModels | null): string {
  const groups = new Map<string, TicketKind[]>();
  for (const kind of Object.keys(KIND_DEFAULTS) as TicketKind[]) {
    const row = overrides?.[kind];
    const p = taskModel(kind, overrides);
    const key = row?.provider
      ? `${AI_NAMES[row.provider] ?? row.provider} ${row.model || "its default model"} at ${row.effort || "its default effort"}`
      : `${p.model} at ${p.effort}`;
    groups.set(key, [...(groups.get(key) ?? []), kind]);
  }
  return [...groups].map(([pick, kinds]) => `${kinds.join(", ")}: ${pick}`).join("; ");
}

/** Version each alias means in Claude Code 2.1.322, for labels until a run reports the real one. */
export const KNOWN_VERSIONS: Record<string, string> = { opus: "5.5", fable: "5.2", sonnet: "5.5", haiku: "5.5" };

/** "claude-fable-5-2[1m]" → ["fable", "5.2"]; "claude-haiku-4-5-20251001" → ["haiku", "4.5"]; null without a version. */
export function familyVersion(id: string | null | undefined): [string, string] | null {
  if (!id) return null;
  const m = /claude-(opus|sonnet|haiku|fable|mythos)-(\d+)(?:-(\d{1,2}))?(?=$|[-[])/i.exec(id.trim());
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

/** Versions the board learned from real runs (family → "5.2"); the UI fills it from /api/claude/defaults. */
let learned: Record<string, string> = {};
/** When each family's current version was first seen in a run (family → ISO time), from /api/claude/defaults. */
let learnedSince: Record<string, string> = {};
export function setLearnedVersions(v: Record<string, string> | null | undefined, since?: Record<string, string> | null): void {
  learned = v ?? {};
  learnedSince = since ?? {};
}

/** Which version an alias means today: learned from runs, else the built-in table, else null. */
export function aliasVersion(alias: string): string | null {
  const a = alias.toLowerCase();
  return learned[a] ?? KNOWN_VERSIONS[a] ?? null;
}

const cap = (s: string) => s[0].toUpperCase() + s.slice(1).toLowerCase();

/** A bare alias ("fable", "opus[1m]") as its family name, or null for anything else. */
function aliasOf(m: string): string | null {
  const x = /^(opus|sonnet|haiku|fable)(\[1m\])?$/i.exec(m.trim());
  return x ? x[1].toLowerCase() : null;
}

/** Picker label: "Fable (5.2)"; the bare name when the version is unknown; other ids as they are. */
export function pickerLabel(m: string): string {
  const a = aliasOf(m);
  if (!a) return m;
  const v = aliasVersion(a);
  return v ? `${cap(a)} (${v})` : cap(a);
}

/** An alias as people say it today ("Fable 5.2"), or null when m isn't a bare alias. */
export function aliasLabel(m: string | null | undefined): string | null {
  const a = m ? aliasOf(m) : null;
  if (!a) return null;
  const v = aliasVersion(a);
  return v ? `${cap(a)} ${v}` : cap(a);
}

/** Picker options for a model Select: the aliases, then a saved custom id so it stays shown. */
export function modelOptions(current?: string | null, skip?: string | null): { value: string; label: string }[] {
  return [
    ...MODELS.filter((m) => m !== skip).map((m) => ({ value: m, label: pickerLabel(m) })),
    ...(current && !MODELS.includes(current) ? [{ value: current, label: current }] : []),
  ];
}

/** What a ticket's runs use: its model, effort level (null: Claude Code's default) and whether ultracode is on. */
export interface RunPick {
  model: string | null;
  effort: string | null;
  ultracode: boolean;
}

/**
 * The model and effort a ticket runs on, in the order the server picks them (board.ts chatArgs, commands.ts runOptions):
 * the ticket's own; for a main ticket the board's Main ticket model; then the board's model and effort; then the model
 * and effort Claude Code itself defaults to (its settings.json, from /api/claude/defaults). A tool ticket's kind (Task models) is
 * written onto the ticket when it is made, so it shows as the ticket's own. "ultracode" saved as the effort reads as
 * xhigh with ultracode on.
 */
export function resolveRun(
  t: { model?: string | null; effort?: string | null; ultracode?: boolean | null; main?: boolean | null },
  p: { model?: string | null; mainModel?: string | null; effort?: string | null; ultracode?: boolean | null } | null | undefined,
  claude?: { model?: string | null; effort?: string | null } | null,
): RunPick {
  const level = (e: string | null | undefined) => (e === "ultracode" ? "xhigh" : e || null);
  const legacy = (e: string | null | undefined) => (e === "ultracode" ? true : undefined);
  return {
    model: t.model || (t.main ? p?.mainModel : null) || p?.model || claude?.model || null,
    effort: level(t.effort) ?? level(p?.effort) ?? level(claude?.effort),
    ultracode: t.ultracode ?? legacy(t.effort) ?? p?.ultracode ?? legacy(p?.effort) ?? false,
  };
}

/** "Opus", "Sonnet 5.5"…: the model as people say it. */
export function modelLabel(m: string | null | undefined): string {
  if (!m) return "Default model";
  // An alias ("fable") means the newest version: say which one it is today.
  const alias = aliasLabel(m);
  if (alias) return alias;
  const x = /(opus|sonnet|haiku|fable)(?:[-\s]?(\d+)[-.](\d+))?/i.exec(m);
  if (!x) return m;
  const name = x[1][0].toUpperCase() + x[1].slice(1).toLowerCase();
  return x[2] ? `${name} ${x[2]}.${x[3]}` : name;
}

/** "Opus 5.5 · medium", "Fable 5.2 · xhigh · ultracode": what a ticket runs on (see resolveRun). */
export function runText(r: RunPick): string {
  return [modelLabel(r.model), r.effort ?? "default effort", r.ultracode ? "ultracode" : null].filter(Boolean).join(" · ");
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
  const family = fam && MODELS.includes(fam) ? fam : null;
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
