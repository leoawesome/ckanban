// Words of a ⌘K query found in a chat snippet, for the highlight: the daemon matches where a word of the message
// starts with a word of the query, any case (rust/board/crates/sessions/src/sessions/chat_index.rs); this marks the same places.

/** The query's words, lower case, no repeats (at most 8, as the daemon uses). */
export function queryWords(q: string): string[] {
  const seen = new Set<string>();
  return q.toLowerCase().split(/\s+/).map((w) => w.replace(/^["'“”]+|["'“”]+$/g, "")).filter((w) => w && !seen.has(w) && seen.add(w)).slice(0, 8);
}

const wordChar = (c: string | undefined) => !!c && /[\p{L}\p{N}_]/u.test(c);

/** Characters kept in front of the found word on a phone, whose lines hold about 45 in all. */
const LEAD = 16;

/** The text from a few words before the first found word, for a phone: there the server's own start (about 53 characters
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

/** Character indexes (UTF-16, as `highlightRuns` takes them) of every match of a query word at a word start. */
export function wordHits(text: string, q: string): number[] {
  const lower = text.toLowerCase();
  // Lower-casing can change a string's length (rare letters): then nothing is marked rather than the wrong letters.
  if (lower.length !== text.length) return [];
  const at = new Set<number>();
  for (const w of queryWords(q)) {
    let from = 0;
    for (;;) {
      const i = lower.indexOf(w, from);
      if (i < 0) break;
      if (!wordChar(w[0]) || !wordChar(text[i - 1])) for (let k = i; k < i + w.length; k++) at.add(k);
      from = i + 1;
    }
  }
  return [...at].sort((a, b) => a - b);
}
