import { plainMarkdown } from "../features/ticket/miniMarkdown";

export interface FuzzyMatch {
  /** Lower is better. Below -500: the query is a substring (below -1000: at a word start). */
  score: number;
  /** Indexes of the matched characters in the text, for highlighting. */
  at: number[];
}

/** Letters must appear in order; word starts and runs score best. Null = no match. */
export function fuzzyMatch(text: string, query: string): FuzzyMatch | null {
  const t = text.toLowerCase();
  const q = query.toLowerCase().replace(/\s+/g, "");
  if (!q) return { score: 0, at: [] };
  const direct = t.indexOf(q);
  if (direct >= 0) {
    const at = Array.from({ length: q.length }, (_, i) => direct + i);
    return { score: direct === 0 || /\W/.test(t[direct - 1]) ? -1000 + direct : -500 + direct, at };
  }
  let score = 0;
  let last = -1;
  const at: number[] = [];
  for (const ch of q) {
    const i = t.indexOf(ch, last + 1);
    if (i < 0) return null;
    score += i - last - 1;
    at.push(i);
    last = i;
  }
  return { score, at };
}

/**
 * Each typed word (lowercase) at the start of a word in the text (lowercase), or anywhere for one that begins with a
 * Chinese character, as Chinese has no spaces; in any order. Where they stand, or null when one is missing.
 */
function wordsAt(t: string, words: string[], occurrences?: Occurrence[]): Set<number> | null {
  const at = new Set<number>();
  for (const w of words) {
    const chinese = /^\p{Script=Han}/u.test(w);
    let found = false;
    for (let i = t.indexOf(w); i >= 0; i = t.indexOf(w, i + 1)) {
      if (i && !chinese && !/\W/.test(t[i - 1])) continue;
      found = true;
      for (let k = 0; k < w.length; k++) at.add(i + k);
      if (!occurrences) break;
      occurrences.push({ i, word: w });
    }
    if (!found) return null;
  }
  return at;
}

/** Whether two or more typed words are all in the text by bestMatch's word rule, never by scattered letters. */
export function hasWords(text: string, query: string): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length < 2) return false;
  const t = text.toLowerCase();
  return t.length === text.length && !!wordsAt(t, words);
}

/**
 * fuzzyMatch, but typed words with spaces between them count as found when the text has them as a phrase, or each one
 * at the start of a word (a word that begins with a Chinese character: anywhere, as Chinese has no spaces), in any
 * order. fuzzyMatch alone drops the spaces, so "holiday hours" would only be scattered
 * letters in "Holiday hours on every page". The daemon searches the Done titles by the same two rules (best_match and
 * fuzzy_match in rust/board/crates/data/src/index/cmdbar.rs): change both.
 */
export function bestMatch(text: string, query: string): FuzzyMatch | null {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const t = text.toLowerCase();
  // Lower-casing can change a string's length (rare letters): the positions would be wrong.
  if (words.length < 2 || t.length !== text.length) return fuzzyMatch(text, query);
  const wordStart = (i: number) => i === 0 || /\W/.test(t[i - 1]);
  const span = (i: number, n: number) => Array.from({ length: n }, (_, k) => i + k);
  const phrase = words.join(" ");
  const direct = t.indexOf(phrase);
  if (direct >= 0) return { score: Math.min((wordStart(direct) ? -1000 : -500) + direct, -1), at: span(direct, phrase.length) };
  const at = wordsAt(t, words);
  if (!at) return fuzzyMatch(text, query);
  return { score: -1, at: [...at].sort((a, b) => a - b) };
}

/** Text split into plain and matched runs, for <mark>. */
export function highlightRuns(text: string, at: number[]): { text: string; hit: boolean }[] {
  const hits = new Set(at);
  const out: { text: string; hit: boolean }[] = [];
  for (let i = 0; i < text.length; i++) {
    const hit = hits.has(i);
    const last = out[out.length - 1];
    if (last && last.hit === hit) last.text += text[i];
    else out.push({ text: text[i], hit });
  }
  return out;
}

/** 0 word-start substring, 1 substring elsewhere, 2 letters in order. */
export function matchTier(score: number): 0 | 1 | 2 {
  if (score < -500) return 0;
  if (score < 0) return 1;
  return 2;
}

/** The fields ranking needs (TicketRow in api.ts); kept here so this file has no browser imports. */
export interface RankRow {
  id?: string;
  profile: string;
  title: string;
  status: string;
  running: boolean;
  updatedAt: string;
  body?: string;
  /** Its last result summary (Claude's last comment). */
  summary?: string;
  prUrl?: string | null;
  /** Set for a task without a card of its own: after a card that matches just as well. */
  mainTicket?: { id: string } | null;
}

/** Where a ticket matched when it wasn't its title: a short excerpt with the match marked. */
export interface Snippet {
  field: "summary" | "body" | "pr";
  text: string;
  at: number[];
}

export interface TicketHit<R extends RankRow> {
  row: R;
  at: number[];
  snippet?: Snippet;
  /** Only the letters are in the title, scattered: nothing really matched. */
  loose?: true;
}

const SNIPPET_BEFORE = 40;
const SNIPPET_LEN = 140;

type Occurrence = { i: number; word: string };

/** Prefer the first window that fits the most distinct query words. */
function excerptStart(hits: Occurrence[]): number {
  hits.sort((a, b) => a.i - b.i);
  const counts = new Map<string, number>();
  let left = 0, best = 0, start = 0;
  for (const { i, word } of hits) {
    counts.set(word, (counts.get(word) ?? 0) + 1);
    while (hits[left].i < i - SNIPPET_LEN + word.length && hits[left].i < i) {
      const key = hits[left++].word;
      const n = counts.get(key)!;
      if (n === 1) counts.delete(key);
      else counts.set(key, n - 1);
    }
    if (counts.size > best) {
      best = counts.size;
      start = Math.max(0, hits[left].i - SNIPPET_BEFORE, i + word.length - SNIPPET_LEN);
      if (start > hits[left].i) start = hits[left].i;
    }
  }
  return start;
}

function snippetQuery(query: string) {
  const parts = query.trim().split(/\s+/);
  const phrase = new RegExp(parts.map(w => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s+"), "i");
  return { phrase, words: [...new Set(parts.map(w => w.toLowerCase()))], multi: parts.length > 1 };
}

/** Like snippet_score in cmdbar.rs: match raw text, then locate the marks on its one-line preview. */
export function findSnippet(text: string, query: string): { score: number; text: string; at: number[] } | null {
  if (!text || !query.trim()) return null;
  return snippet(text, snippetQuery(query));
}

function snippet(text: string, { phrase, words, multi }: ReturnType<typeof snippetQuery>) {
  if (!text) return null;
  const raw = phrase.exec(text);
  if (!raw) {
    if (!multi) return null;
    const lower = text.toLowerCase();
    if (lower.length !== text.length || !wordsAt(lower, words)) return null;
  }
  const score = raw ? (raw.index === 0 || /\W/.test(text[raw.index - 1]) ? -1000 : -500) + Math.min(raw.index, 499) : 0;
  function excerpt(line: string) {
    const m = raw && phrase.exec(line);
    const hits: Occurrence[] = [];
    const lower = raw ? "" : line.toLowerCase();
    const marked = m ? new Set(Array.from({ length: m[0].length }, (_, k) => m.index + k))
      : !raw && lower.length === line.length ? wordsAt(lower, words, hits) : null;
    if (!marked) return null;
    let from = m ? Math.max(0, m.index - SNIPPET_BEFORE) : excerptStart(hits);
    const first = m ? m.index : hits.find(h => h.i >= from)!.i;
    if (from && line[from - 1] !== " ") {
      const space = line.indexOf(" ", from);
      if (space >= 0 && space < first) from = space + 1;
    }
    const end = Math.max(from + SNIPPET_LEN, first + (m?.[0].length ?? 0));
    const offset = from ? 1 - from : 0;
    const at = [...marked].filter(i => i >= from && i < end).sort((a, b) => a - b).map(i => i + offset);
    return { score, text: (from ? "…" : "") + line.slice(from, end).trimEnd() + (end < line.length ? "…" : ""), at };
  }
  const flat = (s: string) => s.replace(/\s+/g, " ").trim();
  // An address or even a Markdown sign can itself be the match.
  return excerpt(flat(plainMarkdown(text, { keepAddresses: false })))
    ?? excerpt(flat(plainMarkdown(text, { keepAddresses: true }))) ?? excerpt(flat(text));
}

/** The PR number from a GitHub pull request URL. */
export function prNumber(url: string | null | undefined): string | null {
  return url?.match(/\/pull\/(\d+)/)?.[1] ?? null;
}

/** PR number first, then phrase before loose words, summary first on a tie. */
function otherMatch(row: RankRow, query: string, terms: ReturnType<typeof snippetQuery>): (Snippet & { score: number }) | null {
  const pr = prNumber(row.prUrl);
  const num = query.trim().replace(/^#/, "");
  if (pr && /^\d+$/.test(num) && pr === num) {
    const text = `PR #${pr}`;
    return { field: "pr", text, at: Array.from({ length: text.length - 3 }, (_, i) => i + 3), score: -2000 };
  }
  let best: (Snippet & { score: number }) | null = null;
  for (const field of ["summary", "body"] as const) {
    const m = snippet(row[field] ?? "", terms);
    if (m && (!best || matchTier(m.score) < matchTier(best.score))) best = { field, ...m };
  }
  return best;
}

/**
 * ⌘K ticket results. With a query: the ticket with exactly that ID, then the title (word start, then anywhere),
 * then the PR number, result summary or description (shown as a snippet). A phrase in those fields beats loose words.
 * Scattered title letters (`loose`) are a last resort. Within
 * the same kind of match the current board's tickets come first. Without a query: tickets still in play
 * (not Done), running ones first, then the most recently touched, current board first.
 */
export function rankTickets<R extends RankRow>(rows: R[], query: string, current: string | null, limit = 30): TicketHit<R>[] {
  const here = (r: R) => (r.profile === current ? 0 : 1);
  if (!query.trim()) {
    return rows
      .filter((r) => r.status !== "done")
      .sort((a, b) => here(a) - here(b) || Number(b.running) - Number(a.running) || b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, limit)
      .map((row) => ({ row, at: [] }));
  }
  const id = query.trim().toLowerCase();
  const terms = snippetQuery(query);
  // Ranks: -1 the exact ID, 0-1 title substring, 2 PR or phrase, 3 summary or description words, 4 scattered title letters.
  const hits: (TicketHit<R> & { rank: number; score: number })[] = [];
  for (const row of rows) {
    if (row.id?.toLowerCase() === id) {
      hits.push({ row, at: [], rank: -1, score: 0 });
      continue;
    }
    const m = bestMatch(row.title, query);
    const tier = m ? matchTier(m.score) : null;
    if (m && tier !== 2) {
      hits.push({ row, at: m.at, rank: tier!, score: m.score });
      continue;
    }
    const other = otherMatch(row, query, terms);
    if (other) {
      const { score, ...snippet } = other;
      hits.push({ row, at: [], snippet, rank: score < 0 ? 2 : 3, score });
    } else if (m) hits.push({ row, at: m.at, rank: 4, score: m.score, loose: true });
  }
  const real = hits.filter((h) => h.rank < 4);
  return (real.length ? real : hits)
    .sort((a, b) => a.rank - b.rank || here(a.row) - here(b.row) || a.score - b.score
      || Number(!!a.row.mainTicket) - Number(!!b.row.mainTicket) || b.row.updatedAt.localeCompare(a.row.updatedAt))
    .slice(0, limit)
    .map(({ row, at, snippet, loose }) => ({ row, at, ...(snippet ? { snippet } : {}), ...(loose ? { loose } : {}) }));
}
