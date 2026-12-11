// Words and counts for the Board settings window (BoardSettingsDialog): its five sections, each section's one-line
// summary in the side list, the unsaved-change count and the footer's lines. Plain helpers, no React, so tests can
// import them.
import type { ClaudeAccountsState } from "../../lib/api/types/claudeAccounts";
import type { UsageResult } from "../usage/usage";
import { usageWindows } from "../usage/usage";
import { clockTime } from "../usage/limitText";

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

/** The footer: "1 unsaved change", "3 unsaved changes". */
export const unsavedText = (n: number): string => `${n} unsaved change${n === 1 ? "" : "s"}`;

export const IDLE_NOTE = "Changes apply from the next run.";
export const SAVED_NOTE = "Saved. Changes apply from the next run.";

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

/** The used-up line under an account whose plan window is full: "Used up. Resets 14:00.", or null. */
export function accountWarning(u: UsageResult | null, now = Date.now()): string | null {
  const full = usageWindows(u).filter((w) => w.percent >= 100);
  if (!full.length) return null;
  const at = full.map((w) => w.resetsAt).filter((r): r is string => !!r).sort().at(-1);
  return at ? `Used up. Resets ${clockTime(at, now)}.` : "Used up.";
}

/** The line under the accounts: whether the board moves new runs by itself, and that accounts are for every board. */
export function accountsNote(s: ClaudeAccountsState): string {
  const shared = "Accounts are shared by every board.";
  if (s.accounts.length < 2) return shared;
  return s.auto
    ? `New runs move to another account by themselves when one runs out. ${shared}`
    : `New runs stay on the account in use (switching by itself is off). ${shared}`;
}
