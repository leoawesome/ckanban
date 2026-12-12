/** Ticket ids ("t_20261114_ekqu") in text: found where they stand as a word, so the view can link them (StatusBlock, Markdown). */
import { MAX_LINKED_IDS } from "../../lib/ticketLinkContext";

export type TextPart = { text: string } | { id: string; title: string };

/**
 * A ticket id standing on its own. Not part of a longer word (`xt_…`, `t_…x_y`), a file path or URL (`outputs/t_…/notes.md`,
 * `https://x/t_…`, `?id=t_…`, `t_….md`). A full stop after it ends the sentence ("see t_….") and still counts.
 * A JSON-escaped line break or tab (`\n`, `\r`, `\t`: backslash + letter, as in a tool's input shown as JSON) counts as
 * a space on either side, and so does an escaped quote (`\"`) after it; an escaped backslash (`\\n`) does not, so
 * `C:\\notes\\t_…` stays a path.
 */
const ID = /(?:(?<=(?:^|[^\\])(?:\\\\)*\\[nrt])|(?<![\w/\\.:=@#~-]))t_\d{8}_[a-z0-9]+(?!(?!\\[nrt"])[\w/\\-]|\.\w)/g;

/** Where ticket ids stand in a piece of text, in order. */
export function ticketIdMatches(text: string): { id: string; at: number }[] {
  if (!text.includes("t_")) return [];
  return [...text.matchAll(ID)].map((m) => ({ id: m[0], at: m.index! }));
}

/** The ticket ids in a text (each once, in order), at most `MAX_LINKED_IDS`: the ones worth looking up. */
export function ticketIdsIn(text: string): string[] {
  return [...new Set(ticketIdMatches(text).map((m) => m.id))].slice(0, MAX_LINKED_IDS);
}

/**
 * Where the ids to link stand: those of the text's first `MAX_LINKED_IDS` distinct ids (the rest stay plain text).
 * `keep`: the ids already kept, shared across the pieces of one message (a rendered message is many text nodes).
 */
export function linkableIdMatches(text: string, keep = new Set<string>()): { id: string; at: number }[] {
  return ticketIdMatches(text).filter((m) => {
    if (keep.has(m.id)) return true;
    if (keep.size >= MAX_LINKED_IDS) return false;
    keep.add(m.id);
    return true;
  });
}

/**
 * Splits text into plain pieces and known tickets. Ids not in `titles` stay plain text.
 * Runs on a few status lines at a time, so a plain regex over each is fine.
 */
export function ticketParts(text: string, titles: ReadonlyMap<string, string>): TextPart[] {
  const parts: TextPart[] = [];
  let last = 0;
  for (const m of ticketIdMatches(text)) {
    const title = titles.get(m.id);
    if (title === undefined) continue;
    if (m.at > last) parts.push({ text: text.slice(last, m.at) });
    parts.push({ id: m.id, title: title || m.id });
    last = m.at + m.id.length;
  }
  if (last < text.length) parts.push({ text: text.slice(last) });
  return parts;
}

/**
 * Whether the text right around an id already says its title ("Fix login (t_…)", "t_… “Fix login”"), so the title
 * isn't shown twice.
 */
export function titleNearby(before: string, after: string, title: string): boolean {
  const t = title.trim().toLowerCase();
  if (!t) return true;
  const near = t.length + 6;
  return before.slice(-near).toLowerCase().includes(t) || after.slice(0, near).toLowerCase().includes(t);
}
