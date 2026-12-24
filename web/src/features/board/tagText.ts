import type { CSSProperties } from "react";
import { onBoard } from "../family/family";

/** Same rules as the server's normalizeTag (src/board/tags.ts): trimmed, lowercase, no leading #, spaces become dashes. */
export const TAG_MAX_LEN = 24;
export function normalizeTag(v: string): string {
  return v.trim().replace(/^#+/, "").trim().toLowerCase().replace(/\s+/g, "-").slice(0, TAG_MAX_LEN).replace(/-+$/, "");
}

/** Stable hue (0-359) for a tag name: the same name always gets the same color, with no settings. */
export function tagHue(name: string): number {
  // FNV-1a: similar names (xhs, video) still land far apart on the color wheel.
  let h = 0x811c9dc5;
  for (const ch of name) h = Math.imul(h ^ ch.charCodeAt(0), 0x01000193) >>> 0;
  return h % 360;
}

/** Inline style for a tag chip: the hue goes in --tag-h, styles.css turns it into light/dark colors. */
export const tagStyle = (name: string): CSSProperties => ({ "--tag-h": tagHue(name) } as CSSProperties);

/** The search box: `#post kitchen` → tags ["post"] and text "kitchen". A lone "#" is ignored. */
export function parseSearch(query: string): { tags: string[]; text: string } {
  const tags: string[] = [];
  const words: string[] = [];
  for (const w of query.trim().split(/\s+/).filter(Boolean)) {
    if (w.startsWith("#")) {
      const tag = normalizeTag(w);
      if (tag && !tags.includes(tag)) tags.push(tag);
    } else words.push(w);
  }
  return { tags, text: words.join(" ").toLowerCase() };
}

/** The ticket has at least one of these tags (no tags asked: every ticket), like the other filter chips. */
export function hasTags(t: { tags?: string[] }, tags: string[]): boolean {
  return !tags.length || tags.some((g) => t.tags?.includes(g));
}

/** The tag being typed at the end of the search ("" right after the #); null when its last word is no tag. */
export function tagAtEnd(query: string): string | null {
  const word = query.split(/\s/).at(-1)!;
  return word.startsWith("#") ? normalizeTag(word) : null;
}

/** The typed tags as the board knows them: one that isn't a whole tag yet stands for every tag that starts with it. */
export function typedTags(typed: string[], known: TagCount[]): string[] {
  return [...new Set(typed.flatMap((g) => {
    const starts = known.some((k) => k.name === g) ? [] : known.filter((k) => k.name.startsWith(g)).map((k) => k.name);
    return starts.length ? starts : [g];
  }))];
}

export interface TagCount { name: string; count: number }
type Tagged = Parameters<typeof onBoard>[0] & { tags?: string[] };

function countTags(tickets: Tagged[]): Map<string, number> {
  const counts = new Map<string, number>();
  // A task without a card doesn't count: picking the tag wouldn't show it.
  for (const t of tickets) if (t.tags?.length && onBoard(t)) for (const g of t.tags) counts.set(g, (counts.get(g) ?? 0) + 1);
  return counts;
}
const mostUsed = (counts: Map<string, number>): TagCount[] =>
  [...counts].filter(([, count]) => count > 0).map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));

/** These tickets' tags, most used first (ties by name), with how many cards have each. */
export const boardTags = (tickets: Tagged[]): TagCount[] => mostUsed(countTags(tickets));

/**
 * How many cards that aren't loaded have each tag: the server's counts (`all`, for the whole board) without the loaded
 * cards'. An older server sends none: nothing is known of the others then.
 */
export function unseenTags(all: TagCount[] | undefined, held: Tagged[]): TagCount[] {
  const counts = countTags(held);
  return (all ?? []).map(({ name, count }) => ({ name, count: count - (counts.get(name) ?? 0) })).filter((t) => t.count > 0);
}

/** All of the board's tags: the cards not loaded (unseenTags) and the loaded ones as they are now, so a new tag is in it at once. */
export function allTags(unseen: TagCount[], held: Tagged[]): TagCount[] {
  const counts = countTags(held);
  for (const { name, count } of unseen) counts.set(name, (counts.get(name) ?? 0) + count);
  return mostUsed(counts);
}

/** After a page of a search by tags alone: how many more finished cards it has that aren't loaded. */
export function unseenTagged<T extends Tagged & { id: string }>(page: { tickets: T[]; matched?: number }, held: T[], tags: string[]): number {
  const cards = new Set([...held, ...page.tickets].filter((t) => t.status === "done" && onBoard(t) && hasTags(t, tags)).map((t) => t.id));
  return Math.max(0, (page.matched ?? 0) - cards.size);
}
