// Words and counts for the Board settings window (BoardSettingsDialog): its five sections, each section's one-line
// summary in the side list, the unsaved-change count and the footer's lines. Plain helpers, no React, so tests can
// import them.
import type { ClaudeAccountsState } from "../../lib/api/types/claudeAccounts";
import type { UsageResult } from "../usage/usage";
import { usageWindows } from "../usage/usage";
import { clockTime } from "../usage/limitText";
import { PROVIDERS, TASK_ROWS, type ModelPick, type ProviderId } from "../../lib/models";

export type SectionId = "general" | "ai" | "work" | "checks" | "tools";

/** The sections in the side list's order. */
export const SECTIONS: { id: SectionId; name: string; intro: string }[] = [
  { id: "general", name: "General", intro: "The board's name and folder." },
  { id: "ai", name: "AI and models", intro: "Which AI new tickets start on, and the model each AI uses on this board. Each ticket can still pick its own." },
  { id: "work", name: "Where tickets work", intro: "In your folder, or each in its own copy of it, and how a copy gets ready." },
  { id: "checks", name: "Checks and limits", intro: "What the board checks before work is done, and when it warns or pauses." },
  { id: "tools", name: "claude.ai tools", intro: "What this board's runs can use from your claude.ai account." },
];

export const sectionName = (id: SectionId): string => SECTIONS.find((s) => s.id === id)?.name ?? id;

/** One setting as the window compares it: its section and its value (anything JSON can hold). */
export type FieldMap = Record<string, { section: SectionId; value: unknown }>;

/** The settings that differ between the form as opened (or last saved) and now, and the sections they sit in. */
export function changes(opened: FieldMap, now: FieldMap): { count: number; sections: SectionId[] } {
  const sections = new Set<SectionId>();
  let count = 0;
  for (const [key, f] of Object.entries(now)) {
    if (JSON.stringify(opened[key]?.value) === JSON.stringify(f.value)) continue;
    count++;
    sections.add(f.section);
  }
  return { count, sections: SECTIONS.map((s) => s.id).filter((id) => sections.has(id)) };
}

/** A task row's pick as the unsaved count compares it: the same keys in the same order, "" for no AI. */
export const pickKey = (p: ModelPick) => ({ provider: p.provider ?? "", model: p.model, effort: p.effort });

/** A list whose order doesn't matter (files to copy, picked connectors), for the unsaved count only: unticking and
 *  ticking one again is no change. What is sent keeps the user's order. */
export const unordered = (xs: string[]) => [...xs].sort();

/** The form's values, as the unsaved count compares them (boardFields). */
export interface BoardValues {
  name: string; path: string; keepAwake: boolean;
  boardAi: ProviderId; model: string; effort: string; ultracode: boolean; mainModel: string; aiDefaults: Record<string, { model: string; effort: string }>; taskPicks: ModelPick[];
  /** Which AI runs the board's helpers (huddleProvider, frontDeskProvider, helperProvider). */ helperAis: Record<string, ProviderId>;
  workspace: string; folderTurns: boolean; copyFiles: string[]; setupCommand: string; cleanupCommand: string; /** Detect again's result (SetupDetection), compared as a whole. */ detected: unknown;
  doneCheck: string; autoHuddles: boolean; /** Second opinion (twin reviewers). */ twinReviewers: boolean; reviewText: string; capText: string; stallText: string; freshText: string;
  artifacts: boolean; connectorMode: "all" | "none" | "some"; keepConnectors: string[];
}

/** Every setting with its section, for the unsaved-change count (changes() compares the form as opened or last saved
 *  with now). Only for counting: what is sent is updateBody. */
export function boardFields(v: BoardValues): FieldMap {
  const at = (section: SectionId, value: unknown) => ({ section, value });
  return {
    name: at("general", v.name), path: at("general", v.path), keepAwake: at("general", v.keepAwake),
    provider: at("ai", v.boardAi), model: at("ai", v.model), effort: at("ai", v.effort), ultracode: at("ai", v.ultracode), mainModel: at("ai", v.mainModel),
    ...Object.fromEntries(PROVIDERS.filter((id) => id !== "claude").flatMap((id) => [[`${id}Model`, at("ai", v.aiDefaults[id].model)], [`${id}Effort`, at("ai", v.aiDefaults[id].effort)]])),
    ...Object.fromEntries(Object.entries(v.helperAis).map(([k, p]) => [k, at("ai", p)])),
    // One shape per row (a row reset to its default has no provider; a row as opened has provider ""): a row is only
    // counted when its AI, model or effort really differ.
    ...Object.fromEntries(TASK_ROWS.map((r, i) => [`task:${r.kinds[0]}`, at("ai", pickKey(v.taskPicks[i]))])),
    workspace: at("work", v.workspace), folderTurns: at("work", v.folderTurns), copyFiles: at("work", unordered(v.copyFiles)),
    setupCommand: at("work", v.setupCommand), cleanupCommand: at("work", v.cleanupCommand),
    // Detect again's result is saved even when it finds the same files and command (it records where and when).
    setupDetected: at("work", v.detected),
    doneCheck: at("checks", v.doneCheck), autoHuddles: at("checks", v.autoHuddles), twinReviewers: at("checks", v.twinReviewers), reviewLimit: at("checks", v.reviewText),
    runCapUsd: at("checks", v.capText), stallMinutes: at("checks", v.stallText), freshChatTokens: at("checks", v.freshText),
    artifacts: at("tools", v.artifacts), claudeAiConnectors: at("tools", v.connectorMode === "some" ? unordered(v.keepConnectors) : v.connectorMode),
  };
}

/** The footer: "1 unsaved change", "3 unsaved changes". */
export const unsavedText = (n: number): string => `${n} unsaved change${n === 1 ? "" : "s"}`;

export const IDLE_NOTE = "Changes apply from the next run.";
export const SAVED_NOTE = "Saved. Changes apply from the next run.";
/** Phone: how long the Save bar stays up with SAVED_NOTE after a save before it hides. */
export const SAVED_SHOW_MS = 4000;

/** A field the user must fix before Save works, with the section it sits in. */
export interface FieldProblem { section: SectionId; text: string }

/** The footer's line for the first problem: "Fix the spending cap in Checks and limits." */
export const problemText = (p: FieldProblem): string => `${p.text} in ${sectionName(p.section)}.`;

// The side list's one-line summaries, from the values in the form now (saved or not).

export function generalSummary(name: string, keepAwake: boolean, machine: string): string {
  return `${name.trim() || "No name"} · ${machine} ${keepAwake ? "stays awake" : "can sleep"}`;
}

export function aiSummary(defaultAi: string, ais: number): string {
  return `New tickets on ${defaultAi} · ${ais} AI${ais === 1 ? "" : "s"}`;
}

export function workSummary(inFolder: boolean, oneAtATime: boolean, setupCommand: string): string {
  if (inFolder) return oneAtATime ? "In your folder · one at a time" : "In your folder";
  const setup = setupCommand.trim().split("\n")[0];
  return setup ? `Own copy each · ${setup}` : "Own copy each";
}

/** cap: dollars, or null for none (undefined while the box holds something that isn't an amount). */
export function checksSummary(doneCheck: string, cap: number | null | undefined): string {
  return `${doneCheck.trim() ? "Done check on" : "No done check"} · ${cap ? `$${cap} cap per run` : "no spending cap"}`;
}

export function toolsSummary(artifacts: boolean, mode: "all" | "none" | "some", picked: number): string {
  const conn = mode === "all" ? "all connectors" : mode === "none" ? "no connectors" : `${picked} connector${picked === 1 ? "" : "s"}`;
  return `Artifacts ${artifacts ? "on" : "off"} · ${conn}`;
}

// Claude's accounts, shown read only in Claude's card.

/** An account's usage on its row: "5-hour 30% · week 100%" (each window once, no reset: the used-up line says when),
 *  or null without numbers (the shared accountsText line then says why). */
export function accountWindowsLine(u: UsageResult | null): string | null {
  const ws = usageWindows(u);
  const five = ws.find((w) => w.key === "five_hour");
  const week = ws.find((w) => w.key === "seven_day");
  const parts = [five && `5-hour ${Math.round(five.percent)}%`, week && `week ${Math.round(week.percent)}%`].filter(Boolean);
  return parts.length ? parts.join(" · ") : null;
}

/** Which window ran out, in the used-up line. */
const usedUpWhat = (key: string, label: string): string =>
  key === "five_hour" ? "Used up this 5-hour window" : key === "seven_day" ? "Used up this week" : `Used up: ${label.toLowerCase()} limit`;

/** The used-up line under an account whose plan window is full: "Used up this week. Resets 14:00.", or null. With
 *  several full, the one that resets last (runs wait for it). */
export function accountWarning(u: UsageResult | null, now = Date.now()): string | null {
  const full = usageWindows(u).filter((w) => w.percent >= 100)
    .sort((x, y) => (x.resetsAt ?? "").localeCompare(y.resetsAt ?? ""));
  const w = full.at(-1);
  if (!w) return null;
  const what = usedUpWhat(w.key, w.label);
  return w.resetsAt ? `${what}. Resets ${clockTime(w.resetsAt, now)}.` : `${what}.`;
}

/** The line under the accounts: whether the board moves new runs by itself, and that accounts are for every board. */
export function accountsNote(s: ClaudeAccountsState): string {
  const shared = "Accounts are shared by every board.";
  if (s.accounts.length < 2) return shared;
  return s.auto
    ? `New runs move to another account by themselves when one runs out. ${shared}`
    : `New runs stay on the account in use (switching by itself is off). ${shared}`;
}
