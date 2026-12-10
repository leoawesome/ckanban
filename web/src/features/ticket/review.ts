/** Changes tab helpers (kept free of React/DOM so they can be unit tested). */
import { REVIEW_PREFIX } from "../../lib/drafts";

export interface ReviewComment {
  id: string;
  path: string;
  /** Line number in the worktree version of the file. */
  line: number;
  /** The code on that line when the comment was written. */
  code: string;
  text: string;
  /** Sent comments only (kept on the ticket as `review`): waiting for Claude, fixed or still open. */
  state?: ReviewState;
  /** Claude's (or the user's) short note on what changed or why it is still open. */
  note?: string;
}

export type ReviewState = "sent" | "fixed" | "open";

/** What a sent comment shows: a "sent" one is waiting while the ticket works, and counts as open once the run is over. */
export type ShownState = "waiting" | "fixed" | "open" | "unanswered";

/** The most sent comments a ticket keeps (the server refuses more). */
export const MAX_SENT = 50;

export const reviewKey = (slug: string, ticketId: string) => `${REVIEW_PREFIX}${slug}.${ticketId}`;

export const isReviewComments = (v: unknown): v is ReviewComment[] =>
  Array.isArray(v) && v.every((c) => c && typeof c.path === "string" && typeof c.line === "number" && typeof c.text === "string");

export const commentId = () => `c_${Math.random().toString(36).slice(2, 10)}`;

export function shownState(c: ReviewComment, running: boolean): ShownState {
  if (c.state === "fixed") return "fixed";
  if (c.state === "open") return "open";
  return running ? "waiting" : "unanswered";
}

/** Comments that still need work: open, or never answered by a run that is over. */
export const isOpen = (c: ReviewComment, running: boolean) => ["open", "unanswered"].includes(shownState(c, running));

/** The sent list after sending `fresh`: kept within MAX_SENT by dropping the oldest fixed comments, then the oldest. */
export function withSent(sent: ReviewComment[], fresh: ReviewComment[]): ReviewComment[] {
  let all = [...sent, ...fresh.map((c) => ({ ...c, state: "sent" as const, note: undefined }))];
  while (all.length > MAX_SENT) {
    const fixed = all.findIndex((c) => c.state === "fixed");
    all = all.filter((_, i) => i !== (fixed >= 0 ? fixed : 0));
  }
  return all.map(({ note, ...c }) => (note ? { ...c, note } : c));
}

/**
 * Where a sent comment sits in the diff now that Claude may have moved lines: its own line when the code there is
 * unchanged, else the nearest line with the same code, else null (it is listed above the diff).
 */
export function anchorLine(c: Pick<ReviewComment, "line" | "code">, lines: { new: number | null; text: string }[]): number | null {
  const code = c.code.trim();
  const shown = lines.filter((l): l is { new: number; text: string } => l.new !== null);
  if (!code) return shown.some((l) => l.new === c.line) ? c.line : null;
  let best: number | null = null;
  for (const l of shown) {
    if (l.text.trim() !== code) continue;
    if (best === null || Math.abs(l.new - c.line) < Math.abs(best - c.line)) best = l.new;
  }
  return best;
}

/** The one chat message that hands the user's line comments to Claude; `again` when they are open ones sent back. */
export function reviewMessage(comments: ReviewComment[], again = false): string {
  const sorted = comments.slice().sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line);
  const parts = sorted.map((c, i) => {
    const quote = c.code.trim() ? `\n   > ${c.code.trim()}` : "";
    const text = c.text.trim().split("\n").map((l) => `   ${l}`).join("\n");
    const before = again && c.note ? `\n   (Your last note: ${c.note})` : "";
    return `${i + 1}. [${c.id}] \`${c.path}:${c.line}\`${quote}\n${text}${before}`;
  });
  const n = comments.length;
  const head = again
    ? `These review comments are still open (${n} comment${n === 1 ? "" : "s"}). Please have another go at each one:`
    : `Review comments on your changes (${n} comment${n === 1 ? "" : "s"}). Please address each one:`;
  const tail = "When you have handled them, call the `answer_review` tool once with every comment's id (the [c_…] tag), fixed true or false, and a one-line note on what you changed or why it is still open.";
  return `${head}\n\n${parts.join("\n\n")}\n\n${tail}`;
}

export interface TreeDir<F> {
  /** Full folder path (key for collapsing). */
  path: string;
  /** Shown name; chains of single folders are merged ("src/server"). */
  name: string;
  dirs: TreeDir<F>[];
  files: F[];
}

/** Group files by folder: folders first, then files, both by name; single-child folder chains are merged. */
export function buildTree<F extends { path: string }>(files: F[]): TreeDir<F> {
  const root: TreeDir<F> = { path: "", name: "", dirs: [], files: [] };
  for (const f of files) {
    const segs = f.path.split("/");
    let dir = root;
    for (const seg of segs.slice(0, -1)) {
      const path = dir.path ? `${dir.path}/${seg}` : seg;
      let next = dir.dirs.find((d) => d.path === path);
      if (!next) {
        next = { path, name: seg, dirs: [], files: [] };
        dir.dirs.push(next);
      }
      dir = next;
    }
    dir.files.push(f);
  }
  const tidy = (d: TreeDir<F>): TreeDir<F> => {
    let dirs = d.dirs.map(tidy);
    dirs = dirs.map((c) => {
      while (c.files.length === 0 && c.dirs.length === 1) {
        const only: TreeDir<F> = c.dirs[0];
        c = { ...only, name: `${c.name}/${only.name}` };
      }
      return c;
    });
    dirs.sort((a, b) => a.name.localeCompare(b.name));
    const files = d.files.slice().sort((a, b) => a.path.localeCompare(b.path));
    return { ...d, dirs, files };
  };
  return tidy(root);
}

/** Files in the order the tree shows them (used to pick the first file). */
export function treeOrder<F extends { path: string }>(d: TreeDir<F>): F[] {
  return [...d.dirs.flatMap(treeOrder), ...d.files];
}

export const baseName = (path: string) => path.slice(path.lastIndexOf("/") + 1);
