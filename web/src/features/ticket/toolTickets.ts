// Tasks (a main ticket's helpers) have no card unless shown on the board: the board shows one card per feature. Search
// still finds a hidden task and shows its main ticket's card with "via <task title>"; a task shown on the board is a
// card like any other (onBoard). No imports from api.ts, so tests load it.
import { hasWords } from "../../lib/fuzzy";
import { hasTags } from "../board/tagText";
import { mainTicketOf, onBoard, type FamilyTicket } from "../family/family";

type Searchable = FamilyTicket & { body: string; main?: boolean; tool?: boolean; kind?: string | null; showOnBoard?: boolean | null };

/**
 * The board search's text match: q (lowercase) in the ticket's id, title or description, or its words in either text in
 * any order. The server searches Done by the same rule (done_search in data/src/index/scope.rs): change both.
 */
export function textMatch(t: Searchable, q: string): boolean {
  if (t.id.toLowerCase().includes(q) || t.title.toLowerCase().includes(q) || hasWords(t.title, q)) return true;
  const body = t.body.toLowerCase();
  return body.includes(q) || hasWords(t.body, q)
    || (/\s/.test(q) && body.replace(/\s+/g, " ").includes(q.replace(/\s+/g, " ")));
}

/**
 * The cards a board search shows. hit: the text match (empty query: every ticket); keep: tags and filter chips.
 * via: main ticket id to the title of the tool ticket that matched, when the main ticket didn't match itself.
 * lead: the card of the ticket whose id is exactly `id` (a hidden task's is its main ticket's), which its column shows
 * first (columns.ts leadFirst); null without one.
 */
export function searchBoard<T extends Searchable>(tickets: T[], hit: (t: T) => boolean, keep: (t: T) => boolean = () => true, query = true, id = ""): { shown: T[]; via: Map<string, string>; lead: string | null } {
  const via = new Map<string, string>();
  const exact = id ? tickets.find((t) => t.id.toLowerCase() === id) : undefined;
  let lead = exact;
  if (exact && !onBoard(exact)) {
    lead = mainTicketOf(tickets, exact.id);
    // The pasted task names its main ticket's card, also when that card matches the text itself.
    if (lead && onBoard(lead)) via.set(lead.id, exact.title);
  }
  if (query) {
    for (const t of tickets) {
      if (onBoard(t) || !hit(t)) continue;
      const main = mainTicketOf(tickets, t.id);
      if (main && onBoard(main) && !hit(main) && !via.has(main.id)) via.set(main.id, t.title);
    }
  }
  const shown = tickets.filter((t) => onBoard(t) && (hit(t) || via.has(t.id)) && keep(t));
  return { shown, via, lead: lead && shown.includes(lead) ? lead.id : null };
}

/** How many matching Done cards one answer of a Done search holds at most, beside its extras (server: SEARCH_LIMIT in scope.rs). */
export const FOUND_PAGE = 100;

/**
 * After a page of a Done search (words, tags or both): how many more finished cards it has that aren't loaded. Counted by
 * card, so one held already, or sent out of its turn (an exact id, a hidden task's main ticket), counts once.
 */
export function unseenFound<T extends Searchable & { tags?: string[] }>(page: { tickets: T[]; matched?: number }, held: T[], q: string, tags: string[]): number {
  if (!page.matched) return 0;
  const all = [...new Map([...held, ...page.tickets].map((t) => [t.id, t])).values()];
  const { shown } = searchBoard(all, (t) => !q || textMatch(t, q), (t) => t.status === "done" && hasTags(t, tags), !!q, q);
  return Math.max(0, page.matched - shown.length);
}

type Step = FamilyTicket & { tool?: boolean; status: string; outcome?: string | null; runEndedAt?: string | null };
const STEP_OUTCOME: Record<string, string> = { questions: "needs_input", failed: "failed", blocked: "blocked", limit: "limit" };
/** What the board writes after a task's name (`step_wait` in data/src/index/attention.rs: change both). */
const STEP_WORDS = /^ (asks a question|failed|is blocked|hit the usage limit|needs you)/;

/**
 * The task a main ticket's line names ("Build: Cart failed: …"). The board sends its id (`stepId`) only when the main
 * ticket waits for nothing itself. A plan that stopped with the task counts as a wait, so there the task is found by its
 * name. Null when the main ticket's own run asks, is blocked or failed: its own chat says why.
 */
export function namedStep<T extends Step>(ticket: { outcome?: string | null; attention?: { label: string; step?: string; stepId?: string } | null }, tasks: T[]): string | null {
  const att = ticket.attention;
  if (!att?.step) return null;
  if (att.stepId) return att.stepId;
  if (ticket.outcome && Object.values(STEP_OUTCOME).includes(ticket.outcome)) return null;
  const says = (t: T) => [att.label, att.label.replace(/^\w+: /, "")].some((l) => l.startsWith(t.title) && STEP_WORDS.test(l.slice(t.title.length)));
  // The oldest first, as the board picks it; of two names that both fit, the longer one.
  return tasks.filter((t) => t.tool && t.status !== "done" && t.outcome === STEP_OUTCOME[att.step!] && says(t))
    .sort((a, b) => b.title.length - a.title.length || (a.runEndedAt ?? "").localeCompare(b.runEndedAt ?? ""))[0]?.id ?? null;
}
