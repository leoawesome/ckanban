// Pure (no React, no API client), so the root typecheck can follow its test. The ticket's "Don't touch" list: the
// same line rule as the board (`rust/board/src/tickets/dont_touch.rs`, `classify`), kept in step by the shared cases in
// both test files.

/** A crossed file and the list line it matched. */
export interface DontTouchCrossed { file: string; line: string }

/** `Ticket.dontTouchCheck`: the list against the files the ticket changed, worked out when its last run ended. */
export interface DontTouchCheck {
  at: string;
  crossed: DontTouchCrossed[];
  /** Crossed files past the first 50. */
  moreCrossed: number;
  /** How many changed files were compared. */
  changed: number;
  /** "changes": what the Changes tab compares; "edits": the files Claude's edits named (no version history). */
  from: "changes" | "edits";
}

/** One line as the board reads it: "checked" (a file or folder) or "rule" (only told to Claude). */
export interface DontTouchLine { text: string; kind: "checked" | "rule" }

/** Most lines the board keeps. */
export const MAX_LINES = 50;

/** The line as a file or folder pattern, or null for a rule. Same rule as the board's `classify`. */
export function checkedPattern(line: string): string | null {
  let s = line.trim();
  for (const mark of ["- ", "* ", "• "]) {
    if (s.startsWith(mark)) { s = s.slice(mark.length).trim(); break; }
  }
  if (s.length >= 2 && s.startsWith("`") && s.endsWith("`")) s = s.slice(1, -1).trim();
  while (s.startsWith("./")) s = s.slice(2);
  if (!s || /\s/.test(s) || s.startsWith("/") || s.startsWith("~") || s.includes("://") || s.includes("`")) return null;
  if (s.split("/").some((seg) => seg === "..")) return null;
  if (s.includes("/") || s.includes("*")) return s;
  const dot = s.lastIndexOf(".");
  if (dot < 0) return null;
  const ext = s.slice(dot + 1);
  return ext.length >= 1 && ext.length <= 10 && /^[A-Za-z0-9]+$/.test(ext) ? s : null;
}

/** The box's text as the board will save it: lines trimmed, empty ones left out. */
export function listLines(text: string): string[] {
  return text.split("\n").map((l) => l.trim()).filter(Boolean).slice(0, MAX_LINES);
}

/** Each line of the box, sorted. */
export function readLines(text: string): DontTouchLine[] {
  return listLines(text).map((t) => ({ text: t, kind: checkedPattern(t) ? "checked" : "rule" }));
}

/** The folded box's title note: "4 lines", or the invite when empty. */
export function foldNote(lines: number, optional = false): string {
  if (lines === 0) return optional ? "optional" : "add files, folders or rules";
  return `${lines} ${lines === 1 ? "line" : "lines"}`;
}

/** How many files crossed the list (shown and counted). */
export function crossedCount(c: DontTouchCheck | null | undefined): number {
  return c ? c.crossed.length + (c.moreCrossed ?? 0) : 0;
}

/** The card chip, or null when the card shows none: a warning when files crossed the list, a quiet note when the
 *  ticket has checked lines and its last run stayed inside, nothing without a list or before its first check. */
export function cardChip(t: { dontTouch?: string[] | null; dontTouchCheck?: DontTouchCheck | null }): { tone: "warn" | "ok"; text: string } | null {
  const check = t.dontTouchCheck;
  if (!t.dontTouch?.length || !check) return null;
  const n = crossedCount(check);
  if (n > 0) return { tone: "warn", text: `Changed ${n} don't-touch ${n === 1 ? "file" : "files"}` };
  return { tone: "ok", text: "Stayed inside the list" };
}

/** The details box's title. */
export function flagTitle(n: number): string {
  return `Changed ${n} ${n === 1 ? "file" : "files"} on the don't-touch list`;
}

/** Why a file is listed: "inside src/core/" for a folder line, "matches *.lock" for a pattern, "on the list" when the
 *  line is the file itself. */
export function matchedWhy(c: DontTouchCrossed): string {
  const p = checkedPattern(c.line) ?? c.line;
  if (p === c.file) return "on the list";
  if (p.includes("*")) return `matches ${c.line}`;
  return `inside ${c.line}`;
}

/** The chat message "Ask Claude to undo it" sends. */
export function undoMessage(c: DontTouchCheck): string {
  const files = c.crossed.map((x) => `- \`${x.file}\` (${matchedWhy(x)})`).join("\n");
  const more = c.moreCrossed > 0 ? `\n- and ${c.moreCrossed} more on the list` : "";
  return `You changed files on this ticket's don't-touch list:\n${files}${more}\n\nPlease put them back exactly as they were before this ticket and keep the rest of the work. Don't change anything else on the list.`;
}
