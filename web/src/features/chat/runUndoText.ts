// The words of a run's undo card in the ticket chat (RunUndoCard.tsx): plain words, no "snapshot", "clone" or "git".
// The fields used here of `RunUndo` (lib/api), spelled out so the unit test doesn't load the API client.
interface RunUndoKept { path: string; why: string }
interface RunUndo {
  state: string;
  task?: { id: string; title: string };
  count?: number;
  files?: { path: string; change: string }[];
  kept?: RunUndoKept[];
  done?: number;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** "45s", "3 min", "1h 5m". */
export function runLength(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

/** "4 files changed". */
export function filesChanged(r: RunUndo): string {
  return `${plural(r.count ?? r.files?.length ?? 0, "file")} changed`;
}

const Whose = (r: RunUndo) => (r.task ? "The task's" : "The run's");

/** Other work went on in the folder meanwhile. A task's list holds only its own files (the board copied them in itself). */
export function overlapText(r: RunUndo): string {
  return r.task
    ? "Other work was going on in this folder at the same time. This list has only this task's files."
    : "Another ticket was changing files in this folder at the same time, so this list may include its changes.";
}

/** The confirmation's main line. */
export function confirmText(r: RunUndo, redo: boolean): string {
  const files = r.files ?? [];
  const n = r.count ?? files.length;
  if (redo) return `${Whose(r)} changes come back in the ${n === 1 ? "file" : `${n} files`} it changed, as they were when it finished.`;
  const added = files.filter((f) => f.change === "added").length;
  const others = n - added;
  const parts: string[] = [];
  if (others > 0) parts.push(`The ${others === 1 ? "file" : `${others} files`} this ${r.task ? "task" : "run"} changed ${others === 1 ? "goes" : "go"} back to how ${others === 1 ? "it was" : "they were"} just before ${r.task ? "its work came in" : "it started"}.`);
  if (added > 0) parts.push(added === 1 ? "The new file it added is removed." : `The ${added} new files it added are removed.`);
  return parts.join(" ");
}

const names = (kept: RunUndoKept[]) => kept.map((k) => k.path);

/** The note after an undo or redo: ok (green) when every file went, else the files left as they are and why. */
export function resultNote(r: RunUndo): { tone: "ok" | "warn"; lead: string; files: string[]; rest: string } | null {
  if (r.state !== "undone" && r.state !== "redone") return null;
  const kept = r.kept ?? [];
  const done = r.done ?? 0;
  const redo = r.state === "redone";
  if (!kept.length) {
    return { tone: "ok", lead: redo ? `Redone. ${Whose(r)} changes are back in ${done === 1 ? "the file" : `all ${done} files`}.` : `Undone. ${done === 1 ? "The file is" : `All ${done} files are`} back to how ${done === 1 ? "it was" : "they were"} before this ${r.task ? "task's work" : "run"}.`, files: [], rest: "" };
  }
  const same = kept.every((k) => k.why === kept[0].why);
  const why = kept.length === 1 ? kept[0].why : same ? kept[0].why.replace(/^it changed/, "they changed").replace("it was left as it is now", "they were left as they are now") : "they changed again, so they were left as they are now";
  const other = done === 1 ? "the other file" : `the other ${done} files`;
  const others = !done ? "" : redo ? ` ${Whose(r)} changes are back in ${other}.` : ` ${other[0].toUpperCase()}${other.slice(1)} ${done === 1 ? "is" : "are"} back to how ${done === 1 ? "it was" : "they were"}.`;
  return { tone: "warn", lead: `${redo ? "Redone" : "Undone"}, except `, files: names(kept), rest: `: ${why}.${others}` };
}
