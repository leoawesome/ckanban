// Pure (no React, no API client), so the root typecheck can follow its test. `Ticket.bigChange` is this shape.
/** The ticket's change is past the board's review limit (set by the board after a run; null otherwise). */
export interface BigChange { lines: number; files: number; limit: number }

const n = (x: number) => x.toLocaleString("en-US");

/** The warning on an open ticket, null when there is none. */
export function bigChangeOf(t: { status: string; bigChange?: BigChange | null }): BigChange | null {
  return t.status === "done" ? null : t.bigChange ?? null;
}

/** The chip: "612 lines to review". */
export function bigChangeChipText(b: BigChange): string {
  return `${n(b.lines)} lines to review`;
}

/** The panel's title. */
export const BIG_CHANGE_TITLE = "This change is getting big to review";

/** The panel's facts: how big, against the board's limit. */
export function bigChangeFacts(b: BigChange): string {
  const files = b.files === 1 ? "1 file" : `${n(b.files)} files`;
  return `${n(b.lines)} lines changed in ${files}, past this board's limit of ${n(b.limit)}. Lock files and generated files aren't counted.`;
}

export const BIG_CHANGE_WHY = "Smaller changes are quicker to review and easier to trust. Your teammate can keep what's done and suggest the rest as separate tasks.";

/** What the Split button sends to the ticket's Claude. */
export function splitMessage(b: BigChange): string {
  return `This change is already ${n(b.lines)} lines, past my review limit of ${n(b.limit)}. Please don't add more to it. `
    + "Keep what's done as it is and suggest splitting the rest of the work into tasks I can review one at a time.";
}
