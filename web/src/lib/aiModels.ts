// The models and effort levels each AI's pickers offer (New ticket, a ticket's run settings) and how its model names read.
// Claude's come from models.ts; another AI's from its GET /api/providers entry. Plain helpers, no React.
import type { ProviderInfo } from "./api/types/providers";
import { AI_NAMES, EFFORTS, modelOptions, type ProviderId } from "./models";

export { AI_NAMES };

/** The board's own fields for each non-Claude AI's model and effort (Profile codexModel, geminiEffort...). */
type BoardAiFields = { [K in `${Exclude<ProviderId, "claude">}${"Model" | "Effort"}`]?: string | null };

/** The model the board gives tickets on AI `id` that don't pick their own (its codexModel, geminiModel...); null: the
 *  AI's own default. Claude's isn't here (its model has more rules, see models.ts). */
export function boardAiModel(profile: BoardAiFields | null | undefined, id: Exclude<ProviderId, "claude">): string | null {
  return profile?.[`${id}Model`] || null;
}

/** The effort the board gives tickets on AI `id` that don't pick their own; null: the AI's own default. */
export function boardAiEffort(profile: BoardAiFields | null | undefined, id: Exclude<ProviderId, "claude">): string | null {
  return profile?.[`${id}Effort`] || null;
}

/** How to sign in to an AI, as the step before "then come back" or "then tap Check again". `mac`: say "Terminal". */
export function signInStep(id: ProviderId, mac = true): { text: string; command?: string } {
  if (id === "gemini") return { text: "Open Antigravity and sign in" };
  const terminal = mac ? "Open Terminal" : "Open a terminal";
  return { text: terminal, command: id === "claude" ? "claude" : `${id} login` };
}

/** Effort levels when the AI's model list doesn't say: Codex's usual ones (the server takes a few more, see `CODEX_EFFORTS`). */
const CODEX_EFFORTS = ["minimal", "low", "medium", "high", "xhigh"];

/** "Sonnet" for a Claude alias, a full id as it is (the New ticket chip's word). */
const claudeWord = (m: string) => {
  const a = /^(opus|sonnet|haiku|fable)(\[1m\])?$/i.exec(m.trim());
  return a ? a[1][0].toUpperCase() + a[1].slice(1).toLowerCase() + (a[2] ? " (1M)" : "") : m;
};

/** A model id as its AI's list names it ("gpt-5.5-codex" → "GPT-5.5 Codex"); the id itself when the list doesn't know it. */
export function aiModelLabel(provider: ProviderId, id: string, info: ProviderInfo | null | undefined): string {
  if (provider === "claude") return claudeWord(id);
  return plainModelName(info?.models.find((m) => m.id === id)?.label || id);
}

/**
 * A non-Claude model's name in one plain form, whatever its AI's list wrote ("gpt-5.6-sol" and "GPT-6.3-Astra" read
 * "GPT-5.6 Sol" and "GPT-6.3 Astra"). The server's `plain_model_name` (provider/catalog.rs) does the same.
 */
export function plainModelName(name: string): string {
  const out: string[] = [];
  for (const w of name.split(/[-\s_]+/).filter(Boolean)) {
    if (out.at(-1) === "GPT" && /^\d/.test(w)) out[out.length - 1] += `-${w}`;
    else if (w.toLowerCase() === "gpt") out.push("GPT");
    else if (/^\p{L}+$/u.test(w)) out.push(w[0].toUpperCase() + w.slice(1));
    else out.push(w);
  }
  return out.join(" ");
}

/** The model a non-Claude AI uses when nothing picks one: its list's default, else its first. */
export function defaultAiModel(info: ProviderInfo | null | undefined): string | null {
  return info?.models.find((m) => m.default)?.id ?? info?.models[0]?.id ?? null;
}

/** Picker options for the AI's models; a saved id the list doesn't have stays shown. */
export function aiModelOptions(provider: ProviderId, info: ProviderInfo | null | undefined, current?: string | null): { value: string; label: string }[] {
  if (provider === "claude") return modelOptions(current);
  const list = (info?.models ?? []).map((m) => ({ value: m.id, label: plainModelName(m.label || m.id) }));
  return current && !list.some((o) => o.value === current) ? [...list, { value: current, label: current }] : list;
}

/** The effort levels the AI's model takes (Claude: every level; Codex: that model's, else every Codex level). */
export function aiEfforts(provider: ProviderId, info: ProviderInfo | null | undefined, model?: string | null): string[] {
  if (provider === "claude") return EFFORTS;
  const m = info?.models.find((x) => x.id === model) ?? info?.models.find((x) => x.default);
  if (m?.efforts.length) return m.efforts;
  const all = [...new Set((info?.models ?? []).flatMap((x) => x.efforts))];
  return all.length ? all : CODEX_EFFORTS;
}

/** Whether a ticket's AI is fixed: once its first conversation started (Planning counts) another AI can't carry it on. */
export const aiFixed = (t: { conversationProvider?: ProviderId | null; sessionId?: string | null }): boolean => !!(t.conversationProvider || t.sessionId);
