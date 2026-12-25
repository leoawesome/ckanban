// What a ticket's AI can't do on the board, in plain words: one short reason per missing capability (the greyed
// buttons say it under themselves) and the one line at the top of its chat that lists them all. Claude has every
// capability, so it never gets a reason or a line.
import type { ProviderCapabilities } from "./api/types/providers";

/** The capabilities a user can miss on a ticket, in the order the top line lists them. */
export type AiGap = "aside" | "rewind" | "slashCommands" | "artifacts" | "browser" | "branch" | "terminal" | "contextPanel";

const ORDER: AiGap[] = ["aside", "rewind", "slashCommands", "artifacts", "browser", "branch", "terminal", "contextPanel"];

/** "Gemini can't go back to an earlier message: its program has no way to cut a chat." */
export function gapReason(gap: AiGap, name: string): string {
  switch (gap) {
    case "aside": return `${name} can't copy its chat while it works. Ask in this chat, or wait until it has finished.`;
    case "rewind": return `${name} can't go back to an earlier message: its program has no way to cut a chat.`;
    case "slashCommands": return `The / menu's skills and commands don't work with ${name}.`;
    case "artifacts": return `${name} can't publish web pages.`;
    case "browser": return `${name} can use a browser if the board provides one for this ticket. It has no browser of its own.`;
    case "branch": return `${name} can't copy its chat into a new ticket.`;
    case "terminal": return `${name}'s chat can't be opened in your terminal.`;
    case "contextPanel": return `${name} reports how full its memory is, not what fills it.`;
  }
}

/** The words for each gap in the top line's list ("rewind, fork from here, the / menu…"). The breakdown is left out
 *  there: the Context panel says it itself. */
const SHORT: Record<AiGap, string[]> = {
  aside: ["Ask aside"],
  rewind: ["rewind", "fork from here"],
  slashCommands: ["the / menu"],
  artifacts: ["published web pages"],
  browser: ["its own browser"],
  branch: ["copying the chat"],
  terminal: ["the terminal"],
  contextPanel: [],
};

/** The gaps of an AI, in list order (none for Claude, whose capabilities are all on). */
export const aiGaps = (caps: Partial<ProviderCapabilities>): AiGap[] => ORDER.filter((g) => caps[g] === false);

/** "Runs on Gemini: rewind, fork from here, the / menu, published web pages and its own browser aren't available."; with
 *  nothing missing, "Runs on Gemini." */
export function aiNoteText(name: string, caps: Partial<ProviderCapabilities>): string {
  const missing = aiGaps(caps).flatMap((g) => SHORT[g]);
  if (!missing.length) return `Runs on ${name}.`;
  const list = missing.length > 1 ? `${missing.slice(0, -1).join(", ")} and ${missing.at(-1)}` : missing[0];
  return `Runs on ${name}: ${list} ${missing.length > 1 ? "aren't" : "isn't"} available.`;
}
