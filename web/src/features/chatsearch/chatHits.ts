// Words of a ⌘K query found in a chat snippet, for the highlight: the daemon matches where a word of the message
// starts with a word of the query, any case (rust/board/crates/sessions/src/sessions/chat_index.rs); this marks the same places.

/** The query's words, lower case, no repeats (at most 8, as the daemon uses). */
export function queryWords(q: string): string[] {
  const seen = new Set<string>();
  return q.toLowerCase().split(/\s+/).map((w) => w.replace(/^["'“”]+|["'“”]+$/g, "")).filter((w) => w && !seen.has(w) && seen.add(w)).slice(0, 8).map(w => [...w].slice(0, 64).join(""));
}

const wordChar = (c: string | undefined) => !!c && /[\p{L}\p{N}_]/u.test(c);

/** Characters kept in front of the found word on a phone, whose lines hold about 45 in all. */
const LEAD = 16;

/** The text from a few words before the closest group of words, for a phone: there the server's own start (about 53 characters
 *  before it) fills the lines and the word is cut off. A word near the start leaves the text as it is. */
export function fromHit(text: string, q: string): string {
  return nearHit(text, wordHits(text, q)).text;
}

/** Ticket excerpts are one line with a field label, chat messages have two lines. */
export function nearHit(text: string, marks: number[], lead = LEAD) {
  const at = marks[0] ?? 0;
  if (at <= lead + 4) return { text, at: marks };
  // At the start of a word; a longer word than the lead: at the found word itself.
  const space = text.indexOf(" ", at - lead);
  const start = space >= 0 && space < at ? space + 1 : at;
  return { text: `…${text.slice(start)}`, at: marks.map(i => i - start + 1) };
}

/** UTF-16 marks in the shortest passage containing all words. Single words and
 * incomplete excerpts keep all marks (the chat jumps to the first in that case). */
export function wordHits(text: string, q: string, passage = false): number[] {
  const lower = text.toLowerCase();
  if (lower.length !== text.length) return [];
  const words = queryWords(q);
  const hits: { start: number; end: number; word: number }[] = [];
  words.forEach((w, word) => {
    const anywhere = /^\p{Script=Han}/u.test(w) || !wordChar(String.fromCodePoint(w.codePointAt(0)!));
    for (let i = lower.indexOf(w); i >= 0; i = lower.indexOf(w, i + 1)) {
      if (anywhere || !/[\p{L}\p{N}_]$/u.test(text.slice(Math.max(0, i - 2), i))) {
        hits.push({ start: i, end: i + w.length, word });
      }
    }
  });
  if (!hits.length) return [];
  // As in chat_index.rs, at each end take the latest start of each word.
  hits.sort((a, b) => a.end - b.end);
  const latest = words.map(() => -1);
  let best = Infinity, left = 0, right = text.length;
  let start = 0, end = 0, width = 0;
  for (const hit of hits) {
    latest[hit.word] = hit.start;
    const next = Math.min(...latest);
    if (next < 0) continue;
    for (const _ of text.slice(end, hit.end)) width++;
    for (const _ of text.slice(start, next)) width--;
    start = next;
    end = hit.end;
    if (width < best) {
      best = width;
      left = start;
      right = end;
    }
  }
  const at = new Set<number>();
  for (const hit of hits) {
    if ((words.length > 1 || passage) && (hit.start < left || hit.end > right)) continue;
    for (let i = hit.start; i < hit.end; i++) at.add(i);
  }
  const marks = [...at].sort((a, b) => a - b);
  if (passage && best === Infinity) {
    const gap = marks.findIndex((i, n) => n > 0 && i > marks[n - 1] + 1);
    if (gap >= 0) return marks.slice(0, gap);
  }
  return marks;
}
