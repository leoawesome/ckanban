import { NAME } from "../../lib/attachText";

/** Words of the Rewind confirmation (kept free of React so they can be unit tested). */

export type Change = { path: string; status: "A" | "D" | "M" };

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** "This message and 3 later ones are removed" */
export function laterLine(n: number): string {
  if (n <= 0) return "Only this message is removed";
  return `This message and ${plural(n, "later one", "later ones")} are removed`;
}

/** The newer copies a rewind leaves where they are: paths in the folder this ticket's work goes into, names in Outputs. */
export type Stays = { project: string[]; outputs: string[] };

const base = (path: string) => path.split("/").pop()!;
const folderOf = (task?: boolean) => (task ? "the main ticket's copy of the folder" : "your project folder");
/** How many files that are, each once: Outputs names a file by its own name or by its whole path. */
const stayCount = (s: Stays) => s.project.length + s.outputs.filter((o) => !s.project.some((p) => p === o || base(p) === o)).length;

/**
 * "The newer picnic.html stays in your project folder and in Outputs." Null when nothing stays. `still`: said after the
 * rewind. `task`: its work goes into its main ticket's copy.
 */
export function staysLine(s: Stays | null | undefined, { still, task }: { still?: boolean; task?: boolean } = {}): string | null {
  if (!s || (!s.project.length && !s.outputs.length)) return null;
  const verb = (n: number) => (still ? (n === 1 ? "is still" : "are still") : n === 1 ? "stays" : "stay");
  const n = stayCount(s);
  const places = [...(s.project.length ? [folderOf(task)] : []), ...(s.outputs.length ? ["Outputs"] : [])];
  // Not the same files in both places: how many in each.
  if (places.length > 1 && (s.project.length !== n || s.outputs.length !== n))
    return `${plural(s.project.length, "newer file", "newer files")} ${verb(s.project.length)} in ${places[0]} and ${s.outputs.length} in Outputs.`;
  const what = n === 1 ? `The newer ${base(s.project[0] ?? s.outputs[0])}` : `${n} newer files`;
  return `${what} ${verb(n)} in ${places.join(" and in ")}.`;
}

/** The button beside Undo rewind, or null when nothing stays. */
export function putBackLabel(s: Stays | null | undefined): string | null {
  const n = s ? stayCount(s) : 0;
  return n === 0 ? null : n === 1 ? "Put it back there too" : "Put them back there too";
}

/** What that button sends to the teammate, in the user's name. */
export function putBackText(s: Stays, task?: boolean): string {
  const list = (paths: string[]) => paths.map((p) => `\`${p}\``).join(", ");
  const one = stayCount(s) === 1;
  return [
    `I rewound this chat, so ${one ? "this file is" : "these files are"} the earlier version again in this ticket's folder (or gone, if ${one ? "it was" : "they were"} new). `
      + "Please make these copies the same, and keep changes others made there since:\n",
    ...(s.project.length ? [`- ${folderOf(task).replace(/^your/, "my")}: ${list(s.project)}`] : []),
    ...(s.outputs.length ? [`- Outputs: ${list(s.outputs)}`] : []),
  ].join("\n");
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
