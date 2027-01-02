// The Memory page's words: where a line came from, how often a fact was opened, and what a change did.
import { hasWords } from "../../lib/fuzzy";
import type { MemoryChange, MemoryFact, MemoryLine, MemoryView } from "../../lib/api";

/** The two memories, in the order the page shows them. */
export const SIDES = [["board", "This board"], ["all", "All boards"]] as const;

export const countText = (n: number, one: string): string => `${n} ${one}${n === 1 ? "" : "s"}`;

/** "3 found: 2 on this board, 1 for all boards". */
export function foundText(board: number, all: number): string {
  const both = [board && `${board} on this board`, all && `${all} for all boards`].filter(Boolean);
  return both.length ? `${board + all} found: ${both.join(", ")}` : "Nothing found.";
}

/** The lines of `now` that `was` didn't have in that place: what an undo or a redo brought back or moved. */
export function landed(was: Pick<MemoryView, "rules" | "facts">, now: Pick<MemoryView, "rules" | "facts">): MemoryLine[] {
  const key = (l: MemoryLine) => `${l.scope}:${l.kind}:${l.id}`;
  const old = new Set([...was.rules, ...was.facts].map(key));
  return [...now.rules, ...now.facts].filter((l) => !old.has(key(l)));
}

/** "15 Nov" from "2026-11-15", or from a full time. */
export const shortDate = (d: string): string => new Date(d.length > 10 ? d : `${d}T12:00:00`).toLocaleDateString("en-GB", { day: "numeric", month: "short" });

/** "Your correction, 17 Dec". */
export function sourceText({ source: s, date }: Pick<MemoryLine, "source" | "date">): string {
  const from = s.kind === "user" ? "You wrote it"
    : s.kind === "chat" ? "Saved from a chat"
    : s.kind === "ticket" ? "Your correction"
    : s.kind === "meeting" ? "From a meeting"
    : s.kind === "teammate" ? (s.by ? `From @${s.by}` : "From a teammate")
    : "Saved earlier";
  return date ? `${from}, ${shortDate(date)}` : from;
}

/** On a rule marked `withUser`: tasks that work alone and meeting seats don't get it. */
export const WITH_YOU = "only when you’re there";

export const openedText = (n: number): string => (n === 0 ? "not opened yet" : n === 1 ? "opened once" : `opened ${n} times`);

/** A literal fragment in one field, or word beginnings anywhere in the entry. */
export function inMemory(find: string, ...texts: string[]): boolean {
  const query = find.trim().toLowerCase();
  return !query || texts.some((t) => t.toLowerCase().includes(query)) || hasWords(texts.join("\n"), query);
}

/** Facts by topic, in the order the topics first come. */
export function byTopic(facts: MemoryFact[]): [string, MemoryFact[]][] {
  const out = new Map<string, [string, MemoryFact[]]>();
  for (const f of facts) {
    const key = f.topic.toLowerCase();
    if (!out.has(key)) out.set(key, [f.topic, []]);
    out.get(key)![1].push(f);
  }
  return [...out.values()];
}

/** An edit listed with the same words before and after: only who gets the rule or its boards changed, or a fact's words
 *  under the same title. The board doesn't record which, so the list doesn't claim new words. */
export const sameWords = (c: MemoryChange): boolean => c.kind === "edited" && c.old.length === 1 && c.old[0] === c.text;

/** What a change did, as one line. */
export function changeText(c: MemoryChange): string {
  const q = `“${c.text}”`;
  switch (c.kind) {
    case "saved": return `Saved ${q}`;
    case "added": return `Added ${q}`;
    case "forgot": return `Forgot ${q}`;
    case "removed": return `Removed ${q}`;
    case "merged": return `Merged ${c.old.length} lines into ${q}`;
    case "shortened": return `Shortened to ${q}`;
    case "to_fact": return `Made it a fact: ${q}`;
    case "renamed": return `Gave a fact the title ${q}`;
    case "moved": return `Made ${(c.moved ?? []).length === 1 ? "the oldest rule a fact" : "the oldest rules facts"}`;
    case "clash": return "These two rules don’t agree. Change or forget one of them.";
    default: return sameWords(c) ? `Changed ${q}` : `Changed to ${q}`;
  }
}

const CLEANED = new Set(["merged", "shortened", "to_fact", "renamed", "removed", "rewrote", "clash"]);

/** Who did it, before its reason. */
export function changedBy(c: MemoryChange): string {
  if (c.by === "you") return "You, on this page";
  if (c.by === "chat") return "Saved from a chat";
  return CLEANED.has(c.kind) ? "Clean-up" : "";
}
