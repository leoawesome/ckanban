// What a teammate has learned: its notes lines (both scopes, from huddles and the ones the user wrote) and the count the
// editor's Learned row and the gallery's "Learned N" tag show. Plain helpers, no React, so tests can import them.
// The count matches what a helper is told: `lessons_section` (rust/board/crates/prompts/src/team/notes.rs) sends only the
// first NOTES_CAP lines of each file (newest first), so lines past that are listed as not sent and not counted.
// "_all" (notes for every teammate) is never counted here.

/** A notes line, as HuddleNote in lib/api (written out here: importing lib/api pulls DOM code into the root type check). */
export interface HuddleNote {
  text: string;
  by: string;
  date: string | null;
  huddle: string | null;
}

export type NotesScope = "general" | "repo";
export type RoleNotes = { general: HuddleNote[]; repo: HuddleNote[] };

/** One line in the Learned list: where it is in its file, and whether the teammate is told it. */
export interface LearnedLine {
  note: HuddleNote;
  scope: NotesScope;
  /** Its place in its file (what remove takes out). */
  at: number;
  /** In the first `cap` lines of its file: in the teammate's instructions. */
  sent: boolean;
}

/** Lines a teammate is told: the first `cap` of each scope. */
export const learnedCount = (own: RoleNotes | undefined, cap: number): number =>
  own ? Math.min(own.general.length, cap) + Math.min(own.repo.length, cap) : 0;

/** One scope's lines in file order (newest first), past `cap` marked not sent. */
export const learnedLines = (own: RoleNotes | undefined, scope: NotesScope, cap: number): LearnedLine[] =>
  (own?.[scope] ?? []).map((note, at) => ({ note, scope, at, sent: at < cap }));

/** The editor row's value: "3 things", "1 thing", "Nothing yet". */
export const learnedRowText = (n: number): string => (n === 0 ? "Nothing yet" : n === 1 ? "1 thing" : `${n} things`);

/** The list's title: "@blast-radius learned 3 things"; "@qa hasn't learned anything yet". */
export const learnedTitle = (name: string, n: number): string =>
  n === 0 ? `@${name} hasn't learned anything yet` : `@${name} learned ${learnedRowText(n)}`;

/** The gallery tag on a row the user owns: "Learned 3"; null at 0 (no tag). */
export const learnedTag = (n: number): string | null => (n > 0 ? `Learned ${n}` : null);

/** "18 Nov" from a stored "2026-11-18". */
export const shortDate = (d: string): string => new Date(`${d}T12:00:00`).toLocaleDateString("en-GB", { day: "numeric", month: "short" });

/** Where a line came from: "You wrote this", "From a huddle · 18 Nov", "From @reviewer · 18 Nov". */
export function learnedSource(n: HuddleNote): string {
  if (n.by === "you") return "You wrote this";
  const from = n.huddle ? "From a huddle" : `From @${n.by}`;
  return n.date ? `${from} · ${shortDate(n.date)}` : from;
}

/** The ticket a huddle sits on, from the board's huddles or the teammate's recent huddles on this board; null if unknown. */
export function huddleTicket(id: string, huddles: { id: string; hostTicket: string }[], recent: { board: string; huddle: string; ticket: string }[], board: string): string | null {
  return huddles.find((h) => h.id === id)?.hostTicket ?? recent.find((r) => r.huddle === id && r.board === board)?.ticket ?? null;
}
