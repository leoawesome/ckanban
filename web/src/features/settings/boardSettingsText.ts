// Words and counts for the Board settings window (BoardSettingsDialog): its five sections, each section's one-line
// summary in the side list, the unsaved-change count and the footer's lines. Plain helpers, no React, so tests can
// import them.
import type { BoardWork } from "../../lib/api";
import { PROVIDERS, TASK_ROWS, type ProviderId, type TaskModels } from "../../lib/models";
import { rowCounts, rowKey } from "./taskWho";

export type SectionId = "general" | "ai" | "tasks" | "work" | "checks";

/** The sections in the side list's order. */
export const SECTIONS: { id: SectionId; name: string; intro: string }[] = [
  { id: "general", name: "General", intro: "The board's name and folder." },
  { id: "ai", name: "AI and models", intro: "Who new tickets start with, and the model each AI uses on this board. Each ticket can still pick its own." },
  { id: "tasks", name: "Who does tasks", intro: "Choose who works on each kind of task. Existing tasks keep their settings." },
  { id: "work", name: "Where tickets work", intro: "In your folder, or each in its own copy of it, and how a copy gets ready." },
  { id: "checks", name: "Checks and limits", intro: "What the board checks before work is done, and when it warns or pauses." },
];

export const sectionName = (id: SectionId): string => SECTIONS.find((s) => s.id === id)?.name ?? id;

const FOLDER_STAYS = "Your folder and its version history stay as they are.";

/** The Delete row's help. tickets null: not counted (yet). */
export function deleteHelp(tickets: number | null): string {
  if (tickets === 0) return `It has no tickets. ${FOLDER_STAYS}`;
  const what = tickets === 1 ? "its 1 ticket with its chat and files" : `${tickets === null ? "all its" : `its ${tickets}`} tickets with their chats and files`;
  return `Deletes ${what}. ${FOLDER_STAYS}`;
}

/** What "Delete board" says goes with the board: the server removes the board's whole folder. */
export function deleteQuestion(tickets: number | null): string {
  const what = tickets === 0 ? "" : tickets === 1 ? "1 ticket with its chat and the files made in it, and "
    : `${tickets ?? "all"} tickets with their chats and the files made in them, and `;
  return `Deletes ${what}this board's schedules, meetings and memory. This can't be undone.`;
}

/** What works on the board and is stopped with its deletion; "" when nothing does. A ticket counts once, also with a
 * visitor in it, and a meeting once, however many teammates work there. */
export function workLine(work: BoardWork[]): string {
  const ids: Record<"ticket" | "quick chat" | "meeting" | "command", Set<string | undefined>> =
    { ticket: new Set(), "quick chat": new Set(), meeting: new Set(), command: new Set() };
  for (const w of work) {
    const word = w.kind === "quickChat" ? "quick chat" : w.kind === "huddle" ? "meeting" : w.kind === "job" ? "command" : "ticket";
    ids[word].add(w.kind === "huddle" ? w.huddle : w.id);
  }
  const parts = Object.entries(ids).filter(([, s]) => s.size).map(([word, s]) => ({ word, n: s.size, text: `${s.size} ${word}${s.size === 1 ? "" : "s"}` }));
  if (!parts.length) return "";
  const list = parts.length === 1 ? parts[0].text : `${parts.slice(0, -1).map(p => p.text).join(", ")} and ${parts[parts.length - 1].text}`;
  const one = parts.length === 1 && parts[0].n === 1;
  return `${list} ${one ? "is" : "are"} ${parts.every(p => p.word === "command") ? "running" : "working"} and will be stopped.`;
}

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

/** A list whose order doesn't matter (files to copy, picked connectors), for the unsaved count only: unticking and
 *  ticking one again is no change. What is sent keeps the user's order. */
export const unordered = (xs: string[]) => [...xs].sort();

/** The form's values, as the unsaved count compares them (boardFields). */
export interface BoardValues {
  name: string; path: string; keepAwake: boolean;
  boardAi: ProviderId; model: string; effort: string; ultracode: boolean; aiDefaults: Record<string, { model: string; effort: string }>; tasks: TaskModels;
  /** The AIs for meetings and small jobs (huddleProvider, helperProvider). */ helperAis: Record<string, ProviderId>;
  workspace: string; folderTurns: boolean; copyFiles: string[]; setupCommand: string; cleanupCommand: string; /** Detect again's result (SetupDetection), compared as a whole. */ detected: unknown;
  doneCheck: string; reviewText: string; stallText: string; freshText: string;
  artifacts: boolean;
}

/** Every setting with its section, for the unsaved-change count (changes() compares the form as opened or last saved
 *  with now). Only for counting: what is sent is updateBody. */
export function boardFields(v: BoardValues): FieldMap {
  const at = (section: SectionId, value: unknown) => ({ section, value });
  return {
    name: at("general", v.name), path: at("general", v.path), keepAwake: at("general", v.keepAwake),
    provider: at("ai", v.boardAi), model: at("ai", v.model), effort: at("ai", v.effort), ultracode: at("ai", v.ultracode),
    ...Object.fromEntries(PROVIDERS.filter((id) => id !== "claude").flatMap((id) => [[`${id}Model`, at("ai", v.aiDefaults[id].model)], [`${id}Effort`, at("ai", v.aiDefaults[id].effort)]])),
    ...Object.fromEntries(Object.entries(v.helperAis).map(([k, p]) => [k, at("ai", p)])),
    // One change per kind of task, however many of its teammate, model and effort differ.
    ...Object.fromEntries(TASK_ROWS.map(({ kind }) => [`task:${kind}`, at("tasks", rowKey(v.tasks[kind]))])),
    workspace: at("work", v.workspace), folderTurns: at("work", v.folderTurns), copyFiles: at("work", unordered(v.copyFiles)),
    setupCommand: at("work", v.setupCommand), cleanupCommand: at("work", v.cleanupCommand),
    // Detect again's result is saved even when it finds the same files and command (it records where and when).
    setupDetected: at("work", v.detected),
    doneCheck: at("checks", v.doneCheck), reviewLimit: at("checks", v.reviewText),
    stallMinutes: at("checks", v.stallText), freshChatTokens: at("checks", v.freshText),
    artifacts: at("general", v.artifacts),
  };
}

/** The footer: "1 unsaved change", "3 unsaved changes". */
export const unsavedText = (n: number): string => `${n} unsaved change${n === 1 ? "" : "s"}`;

export const SAVED_NOTE = "Saved. Changes apply from the next run.";
/** How long the Save bar stays up with SAVED_NOTE after a save before it hides. */
export const SAVED_SHOW_MS = 4000;

/** A field the user must fix before Save works, with the section it sits in. */
export interface FieldProblem { section: SectionId; text: string }

/** The footer's line for the first problem: "Fix the stalled-run time in Checks and limits." */
export const problemText = (p: FieldProblem): string => `${p.text} in ${sectionName(p.section)}.`;

/** What the folder field says when the server refused the folder on Save; null for any other refusal. */
export function folderRefusal(message: string): string | null {
  const missing = /^path is not a directory: (.*)$/s.exec(message);
  if (missing) return `There is no folder at ${missing[1]}. Choose one that exists.`;
  return /already uses this folder/.test(message) ? message : null;
}
export const FOLDER_NOTE = "Nothing was saved. Fix the folder, then save again.";

/** The values in the page's two folds, as the form has them now. */
export interface FoldValues extends Pick<BoardValues, "copyFiles" | "setupCommand" | "cleanupCommand" | "doneCheck" | "reviewText" | "stallText" | "freshText" | "ultracode"> {
  detected: { copyFiles: string[]; setupCommand: string } | null;
  huddleProvider: ProviderId;
  /** null: that row isn't shown on this board. */
  helperProvider: ProviderId | null;
}

/** Which folds hold a setting that differs from its default, so they open by themselves. What the board found in the
 *  folder by itself (files, setup command) is that setting's default. */
export function foldsHold(v: FoldValues): { copy: boolean; checks: boolean } {
  return {
    copy: JSON.stringify(unordered(v.copyFiles)) !== JSON.stringify(unordered(v.detected?.copyFiles ?? []))
      || v.setupCommand.trim() !== (v.detected?.setupCommand ?? "").trim() || !!v.cleanupCommand.trim(),
    checks: !!v.doneCheck.trim() || v.reviewText.trim() !== "400" || v.stallText.trim() !== "20" || !!v.freshText.trim()
      || v.ultracode || v.huddleProvider !== "claude" || (v.helperProvider ?? "claude") !== "claude",
  };
}

/** The "Teammates and models" row: `who` new tickets start with, `also` what else this board sets itself. */
export interface TeamLine { who: string; also: string | null }

/** `name`: the default teammate as shown ("@pip"), null without one. `own`: this board picked it itself. */
export function teamLine(name: string | null, own: boolean, set: { tasks: TaskModels; small: boolean; models: boolean }): TeamLine {
  const what = [
    ...TASK_ROWS.filter(({ kind }) => rowCounts(set.tasks[kind])).map((r) => r.label),
    ...(set.small ? ["Small jobs"] : []), ...(set.models ? ["Models"] : []),
  ];
  return {
    who: name ? `${name}, ${own ? "set for this board" : "same as all boards"}` : "Nobody picked for new tickets yet",
    also: what.length ? `${own ? "Also set" : "Set"} for this board: ${what.join(", ")}.` : null,
  };
}

// The side list's one-line summaries, from the values in the form now (saved or not).

export function generalSummary(name: string, keepAwake: boolean, machine: string): string {
  return `${name.trim() || "No name"} · ${machine} ${keepAwake ? "stays awake" : "can sleep"}`;
}

/** `who`: the board's default teammate ("@scout"), or the AI of a board without one. */
export function aiSummary(who: string, ais: number): string {
  return `New tickets: ${who} · ${ais} AI${ais === 1 ? "" : "s"}`;
}

export function workSummary(inFolder: boolean, oneAtATime: boolean, setupCommand: string): string {
  if (inFolder) return oneAtATime ? "In your folder · one at a time" : "In your folder";
  const setup = setupCommand.trim().split("\n")[0];
  return setup ? `Own copy each · ${setup}` : "Own copy each";
}
