import { NAME } from "../../lib/attachText";

/** Words of the Rewind confirmation (kept free of React so they can be unit tested). */

export type Change = { path: string; status: "A" | "D" | "M" };

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** "3 later messages are removed" */
export function laterLine(n: number): string {
  if (n <= 0) return "No later messages are removed";
  return `${plural(n, "later message is", "later messages are")} removed`;
}

/** "2 files change back: a.ts, b.ts" (at most 5 names, then "and N more"). */
export function filesLine(changes: Change[]): string {
  if (!changes.length) return "No files have changed since then";
  const names = changes.slice(0, 5).map((c) => c.path.split("/").pop()!);
  const more = changes.length - names.length;
  return `${plural(changes.length, "file changes", "files change")} back: ${names.join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}

/** Why files can't be changed back for this message. */
export function noFilesLine(reason: "no-history" | "no-snapshot" | "quick-chat" | null): string {
  if (reason === "quick-chat") return "Files stay as they are: a quick chat only goes back in the chat.";
  return reason === "no-snapshot"
    ? "Files can't be changed back for this message: no copy of the folder was saved at that point."
    : "Files can't be changed back here: this folder has no version history.";
}

/** Why the Rewind button is off, or null when it can be used. */
export function rewindOff(running: boolean, queued: number): string | null {
  if (running) return "Your teammate is working. Stop it or wait until it has replied.";
  if (queued > 0) return "A message is still waiting to be sent. Send or discard it first.";
  return null;
}

/** A link's target that is a file on the computer (its folder may have spaces, or a pair of brackets, in its name). */
const LOCAL_LINK = new RegExp(`\\]\\(/(?:[^()\\n]|\\([^()\\n]*\\))*/attachments/(${NAME})\\)`, "g");

/**
 * A sent message as it was typed: Claude gets a picture or file as a path on the computer, the message box needs the
 * page's own link to show it. Only a link's target changes, never the user's own words.
 */
export const ownLinks = (text: string) => text.replace(LOCAL_LINK, "](/api/attachments/$1)");

/** The chat box after a rewind: the removed message, above whatever was typed meanwhile. */
export function restoredDraft(sent: string, current: string): string {
  const text = ownLinks(sent);
  return current.trim() && current.trim() !== text.trim() ? `${text}\n\n${current}` : text;
}
