// Pure (no React, no API client), so the root typecheck can follow its test. The "changed outside Claude's edits"
// note: the board's check at a run's end (`rust/board/src/tickets/edit_check.rs`) of the files the ticket really
// changed against the files its runs' own edit calls named.

/** `Ticket.editCheck`: worked out when its last run ended; null when everything matched or nothing could be compared. */
export interface EditCheck {
  at: string;
  /** Changed, but no edit call of Claude's named them (a script, a formatter, a move, a command). */
  outside: string[];
  moreOutside: number;
  /** Named in an edit call, but show no change now. */
  unchanged: string[];
  moreUnchanged: number;
}

const files = (n: number) => `${n} ${n === 1 ? "file" : "files"}`;

/** Files changed outside Claude's edits, shown and counted. */
export function outsideCount(c: EditCheck | null | undefined): number {
  return c ? c.outside.length + (c.moreOutside ?? 0) : 0;
}

/** Edited files with no change left, shown and counted. */
export function unchangedCount(c: EditCheck | null | undefined): number {
  return c ? c.unchanged.length + (c.moreUnchanged ?? 0) : 0;
}

/** The card chip's text, or null: only files changed outside the edits make a chip. */
export function editChip(c: EditCheck | null | undefined): string | null {
  const n = outsideCount(c);
  return n > 0 ? `${n} changed outside Claude's edits` : null;
}

/** The box's title in the ticket. */
export function editBoxTitle(c: EditCheck): string {
  const n = outsideCount(c);
  if (n > 0) return `${files(n)} changed outside Claude's edits`;
  return `Claude edited ${files(unchangedCount(c))} that show no change`;
}

/** The chat message "Ask Claude about these" sends: an explanation, no changes. */
export function askMessage(c: EditCheck): string {
  const list = (xs: string[], more: number) => xs.map((f) => `- \`${f}\``).join("\n") + (more > 0 ? `\n- and ${more} more` : "");
  const parts: string[] = [];
  if (outsideCount(c) > 0) parts.push(`These files changed in this ticket, but not through your own edits:\n${list(c.outside, c.moreOutside)}`);
  if (unchangedCount(c) > 0) parts.push(`You edited these files, but they show no change now:\n${list(c.unchanged, c.moreUnchanged)}`);
  return `${parts.join("\n\n")}\n\nIn a few plain sentences, tell me what changed each one (or why it ended up unchanged) and whether that is wanted. Don't change anything yet.`;
}
