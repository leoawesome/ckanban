// The Memory page's words: where a line came from, how often a fact was opened, and what a change did.
import type { MemoryChange, MemoryFact, MemoryLine } from "../../lib/api";

/** "15 Nov" from "2026-11-15", or from a full time. */
export const shortDate = (d: string): string => new Date(d.length > 10 ? d : `${d}T12:00:00`).toLocaleDateString("en-GB", { day: "numeric", month: "short" });

/** "Your correction, 17 Dec". */
export function sourceText({ source: s, date }: Pick<MemoryLine, "source" | "date">): string {
  const from = s.kind === "user" ? "You wrote it"
    : s.kind === "chat" ? "You said it in a chat"
    : s.kind === "ticket" ? "Your correction"
    : s.kind === "meeting" ? "From a meeting"
    : s.kind === "teammate" ? (s.by ? `From @${s.by}` : "From a teammate")
    : "Saved earlier";
  return date ? `${from}, ${shortDate(date)}` : from;
}

export function openedText(n: number, first = false): string {
  const t = n === 0 ? "not opened yet" : n === 1 ? "opened once" : `opened ${n} times`;
  return first ? t[0].toUpperCase() + t.slice(1) : t;
}

/** Whether one of `texts` has what was typed. */
export const inMemory = (find: string, ...texts: string[]): boolean => !find || texts.some((t) => t.toLowerCase().includes(find.toLowerCase()));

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
    default: return `Changed to ${q}`;
  }
}

const CLEANED = new Set(["merged", "shortened", "to_fact", "renamed", "removed", "rewrote", "clash"]);

/** Who did it, before its reason. */
export function changedBy(c: MemoryChange): string {
  if (c.by === "you") return "You, on this page";
  if (c.by === "chat") return "You said it in a chat";
  return CLEANED.has(c.kind) ? "Clean-up" : "";
}
