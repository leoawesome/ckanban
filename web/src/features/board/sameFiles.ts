import { COLUMNS } from "./columns";

// Pure (no React, no API client), so the root typecheck can follow its test. `Ticket.sameFiles` is this shape.
/** Another active ticket whose copy changes some of the same files. */
/** `inFolder`: both tickets' runs are editing the board's one shared folder right now (no copies). */
export interface SameFilesOther { id: string; title: string; status: string; files: string[]; moreFiles: number; inFolder?: boolean }

/** The warning's line in the popover and the ticket panel, for copies of the folder. */
export const SAME_FILES_WHY = "The second one to land has to fit its change around the first, which can mean an extra fix-up step.";
/** The same for runs sharing one folder: there is no landing step to catch it. */
export const SAME_FOLDER_WHY = "Both tickets are editing the same folder right now, so one may write over the other's change to these files. You can stop one until the other finishes.";

/** The line under the files: the shared-folder one when any of the others edits the same folder. */
export function sameFilesWhy(others: SameFilesOther[]): string {
  return others.some((o) => o.inFolder) ? SAME_FOLDER_WHY : SAME_FILES_WHY;
}

/** The chip's hover text. */
export function sameFilesHint(others: SameFilesOther[]): string {
  return others.some((o) => o.inFolder)
    ? "Another ticket running in the same folder has edited some of the same files. Click to see which."
    : "Another ticket's copy changes some of the same files. Click to see which.";
}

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
