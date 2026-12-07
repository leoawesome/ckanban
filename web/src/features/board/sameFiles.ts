import { COLUMNS } from "./columns";

// Pure (no React, no API client), so the root typecheck can follow its test. `Ticket.sameFiles` is this shape.
/** Another active ticket whose copy changes some of the same files. */
export interface SameFilesOther { id: string; title: string; status: string; files: string[]; moreFiles: number }

/** The warning's line in the popover and the ticket panel. */
export const SAME_FILES_WHY = "The second one to land has to fit its change around the first, which can mean an extra fix-up step.";

/** The other tickets sharing files with this card's copy, none when it shares nothing or isn't active. */
export function sameFilesOthers(t: { status: string; sameFiles?: { others: SameFilesOther[] } | null }): SameFilesOther[] {
  if (t.status !== "in_progress" && t.status !== "review") return [];
  return t.sameFiles?.others ?? [];
}

/** The chip: "Same files as 1 ticket" / "Same files as 3 tickets". */
export function sameFilesChipText(n: number): string {
  return `Same files as ${n} ${n === 1 ? "ticket" : "tickets"}`;
}

/** The popover's title. */
export function sameFilesTitle(n: number): string {
  return n === 1 ? "Also being changed by another ticket" : `Also being changed by ${n} other tickets`;
}

/** "In Progress", "Review": the column the other ticket sits in. */
export function columnName(status: string): string {
  return COLUMNS.find((c) => c.id === status)?.label ?? status;
}

/** "and 3 more" under the first files, null when all are listed. */
export function moreFilesText(n: number): string | null {
  return n > 0 ? `and ${n} more` : null;
}
