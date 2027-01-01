// The chat's rows from its entries: whose turn, the day marks, the board's news in a row together, and which row of a ticket is
// its newest (only that one has buttons). No React here, so the tests need no page.
import type { ChatAsked, ChatEntry, ChatFresh, ChatNews, ChatReminder, ChatReply, ChatSaid, PageChat, PageTicket } from "../../lib/api";
import { plainPreview, sentTime } from "../../lib/time";
import { dividerLabel, layoutTurns, type TurnLayout } from "../chat/chatTurns";

/** One ticket in a row: where it is, and its title as the entry had it. */
export interface NamedTicket {
  key: string; board: string; id: string; title: string;
  /** The board's line: what it said, and when. */
  news?: { what: ChatNews["what"]; at: string };
}
export type ChatRow = { uuid: string; at: string; layout: TurnLayout; tickets: NamedTicket[] } & (
  | { kind: "user"; e: ChatSaid }
  | { kind: "reply"; e: ChatReply }
  | { kind: "reminder"; e: ChatReminder }
  | { kind: "asked"; e: ChatAsked }
  | { kind: "fresh"; e: ChatFresh }
  /** The board's lines that came one after another. */
  | { kind: "news"; list: ChatNews[] });

const named = (t: { board: string; ticketId: string; title: string }): NamedTicket => ({ key: `${t.board}/${t.ticketId}`, board: t.board, id: t.ticketId, title: t.title });

const day = (at: string) => new Date(at).toDateString();
/** Not that a ticket asks in another teammate's chat: the news is there. */
export const isNews = (e: ChatEntry) => (e.kind === "news" && e.what !== "asking") || e.kind === "reminder";

/** The first of the board's lines after `seen`, the user's last look: the ones the count counts. Null: none, or it may
 *  stand in older messages that aren't loaded (`whole`: all of them are). */
export function firstNews(entries: ChatEntry[], seen: string | null, whole: boolean): string | null {
  const from = seen ? Date.parse(seen) : NaN;
  const after = (e: ChatEntry) => Date.parse(e.at) > from;
  if (isNaN(from) || !entries.length || (!whole && after(entries[0]))) return null;
  return entries.find((e) => isNews(e) && after(e))?.uuid ?? null;
}

/**
 * What a chat shows after `/clear`: everything below its newest line. Another teammate's exchange that goes on, or ended
 * after the line, stands below it too. `behind`: the entries above it, on screen after "Show earlier messages" (`earlier`).
 */
export function sinceFresh(entries: ChatEntry[], earlier: boolean): { shown: ChatEntry[]; line: ChatFresh | null; behind: ChatEntry[]; below: ChatEntry[] } {
  const at = entries.findLastIndex((e) => e.kind === "fresh" && !e.queued);
  if (at < 0) return { shown: entries, line: null, behind: [], below: entries };
  const line = entries[at] as ChatFresh;
  const goesOn = (e: ChatEntry) => e.kind === "asked" && (e.state === "away" || (!!e.ended && Date.parse(e.ended) > Date.parse(line.at)));
  const above = entries.slice(0, at);
  const behind = above.filter((e) => !goesOn(e)), below = [...above.filter(goesOn), ...entries.slice(at + 1)];
  return { shown: earlier ? [...behind, line, ...below] : [line, ...below], line, behind, below };
}

/** A line of the board that asks nothing of the user now can stand in a folded one. */
export const foldable = (t: PageTicket | undefined) => !t || (t.state !== "asks" && t.state !== "stuck" && !t.answer);

/** `fresh`: the entry the "New" line stands over (`firstNews`). */
export function chatRows(entries: ChatEntry[], now = Date.now(), fresh: string | null = null): ChatRow[] {
  const rows: Omit<ChatRow, "layout">[] = [];
  const told = (e: ChatNews): NamedTicket => ({ ...named(e), news: { what: e.what, at: e.at } });
  for (const e of entries) {
    const last = rows.at(-1) as ChatRow | undefined;
    if (e.kind === "news") {
      // A row of news breaks at midnight and at the "New" line.
      if (last?.kind === "news" && e.uuid !== fresh && day(e.at) === day(last.at)) {
        last.list.push(e);
        last.at = e.at;
        // Each ticket once, where its newest line stands.
        last.tickets = [...last.tickets.filter((t) => t.key !== named(e).key), told(e)];
      } else rows.push({ uuid: e.uuid, at: e.at, kind: "news", list: [e], tickets: [told(e)] } as Omit<ChatRow, "layout">);
    } else rows.push({ uuid: e.uuid, at: e.at, kind: e.kind, e, tickets: e.kind === "reply" ? e.tickets.map(named) : [] } as Omit<ChatRow, "layout">);
  }
  const from = (r: Omit<ChatRow, "layout">) => (r as ChatRow).kind === "news" ? (r as Extract<ChatRow, { kind: "news" }>).list[0].at : r.at;
  const layout = layoutTurns(rows.map((r) => ({ speaker: r.kind === "user" ? "user" : r.kind === "fresh" ? "line" : "teammate", at: r.at, from: from(r), reply: r.kind === "reply" })), now);
  return rows.map((r, i) => {
    const time = dividerLabel(from(r), now);
    const divider = r.kind === "fresh" ? null : r.uuid === fresh ? `New · ${time}` : i ? layout[i].divider : time;
    return { ...r, layout: { ...layout[i], divider } } as ChatRow;
  });
}

/** The last row that names each ticket. */
export function newestRows(rows: ChatRow[]): Map<string, string> {
  const at = new Map<string, string>();
  for (const r of rows) for (const t of r.tickets) at.set(t.key, r.uuid);
  return at;
}

/** The teammate answered after the user's last look at its chat (the board's own lines have the count). A board from before
 *  `seenAt` can't say. */
export const newReply = ({ last, seenAt }: Pick<PageChat, "last" | "seenAt">): boolean =>
  last?.from === "teammate" && seenAt !== undefined && (seenAt === null || Date.parse(seenAt) < Date.parse(last.at));

/** What a row shows of a ticket it names: all of it (`now`), its name alone, or nothing. */
export type TicketPlace = "now" | "name" | "none";
/**
 * Each ticket stands once with its state, its question and its buttons: in the last row that names it, or in `held`, the
 * row the user is answering in (it must not move away under them). An older row keeps the name as a link, and one that the
 * ticket's news follows directly leaves it out. `later`: tickets the chat names again below these rows (a search's page).
 */
export function ticketPlaces(rows: ChatRow[], later?: ReadonlySet<string>, held?: { key: string; row: string } | null): (key: string, row: number) => TicketPlace {
  const newest = newestRows(rows);
  if (held && rows.some((r) => r.uuid === held.row && r.tickets.some((t) => t.key === held.key))) newest.set(held.key, held.row);
  return (key, i) => {
    if (newest.get(key) === rows[i].uuid) return later?.has(key) ? "name" : "now";
    const next = rows[i + 1];
    return rows[i].kind === "reply" && next?.kind === "news" && next.tickets.some((t) => t.key === key) ? "none" : "name";
  };
}

const REPLIES = /<ckanban-replies\s*>([\s\S]*?)<\/ckanban-replies\s*>/g;
/** A reply's words and the answers it suggests: until the server cuts its hidden block out, it stands in the text. */
/** What a reply did, in order: its short messages (`said`), and the steps between them from number `from` on. */
export function stepsParts<S>(steps: S[], said: { at: number; text: string }[]): ({ said: string } | { from: number; steps: S[] })[] {
  const parts: ReturnType<typeof stepsParts<S>> = [];
  let from = 0;
  const upTo = (to: number) => { if (to > from) parts.push({ from, steps: steps.slice(from, to) }); from = Math.max(from, to); };
  for (const m of said) { upTo(Math.min(m.at, steps.length)); parts.push({ said: m.text }); }
  upTo(steps.length);
  return parts;
}

export function splitReplies(text: string): { text: string; replies: string[] } {
  if (!text.includes("<ckanban-replies")) return { text, replies: [] };
  let replies: string[] = [];
  for (const m of text.matchAll(REPLIES)) {
    try {
      const l: unknown = JSON.parse(m[1].replace(/^\s*```(?:json)?|```\s*$/g, ""));
      const words = Array.isArray(l) ? [...new Set(l.filter((x): x is string => typeof x === "string").map((x) => x.replace(/\s+/g, " ").trim()).filter(Boolean))] : [];
      if (words.length) replies = words.slice(0, 3);
    } catch { /* A block that doesn't read shows no buttons. */ }
  }
  return { text: text.replace(REPLIES, "").replace(/<ckanban-replies\s*>\s*(?:```(?:json)?\s*)?(?:\[[\s\S]*|$)/, "").trim(), replies };
}

/** A reply without the ids after its tickets' titles ("Cake menu (t_…)"), as the chat shows it: for Copy and one-line views. */
export const withoutIds = (text: string) => text.replace(/[^\S\n]*\(t_\d{8}_[a-z0-9]+\)/g, "");

/** A reply in one line, as the list and the search give it (cut short, so a hidden block or an id may have no end). */
export const oneLine = (text: string) => plainPreview(withoutIds(text.replace(/(<ckanban-|\s*CKANBAN_RESULT)[\s\S]*$/, "")).replace(/\s*\((?:t(?:_\w*)?)?(…?)$/, "$1"));

/** The ticket as a row shows it before its state is read, or when the answer left it out. */
export const unknownTicket = (t: NamedTicket): PageTicket =>
  ({ board: t.board, boardName: "", id: t.id, title: t.title, state: "waiting", status: null, label: null, ask: null, who: null, at: null, answer: null });

/** A kept line was taken out or replaced (the board's words, `keep_rule` in rust/board/src/chatpage/rules.rs): the reply
 *  says which, so none goes unseen. */
export const ruleChanged = (saved: string) => /^No longer kept: | \(instead of: /m.test(saved);

const midnight = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();

/** When a teammate's last message came, for its row: "14:05" today, "Thu" in the six days before, then "28 Dec". The year
 *  only once that day has come round again since: before that, "28 Dec" can mean one day only. */
export function rowTime(at: string, now = new Date()): string {
  const d = new Date(at), { text, title } = sentTime(at, now);
  // Rounded: a day is 23 or 25 hours long when the clocks change.
  const days = Math.round((midnight(now) - midnight(d)) / 86_400_000);
  if (days >= 1 && days <= 6) return title.slice(0, 3);
  const again = new Date(d.getFullYear() + 1, d.getMonth(), d.getDate()).getTime() <= midnight(now);
  return text.split(",")[0].replace(/ \d{4}$/, (year) => again ? year : "");
}

/** The teammates under their home boards, in the list's order: the board of the first one stands first, those without one
 *  last. A board is its slug, so two with the same name stay two. Nobody at home anywhere: one group without a name. */
export function byBoard(chats: PageChat[]): { slug: string | null; name: string | null; chats: PageChat[] }[] {
  const groups = new Map<string | null, { slug: string | null; name: string | null; chats: PageChat[] }>();
  for (const c of chats) {
    const slug = c.homeBoard?.slug ?? null;
    if (!groups.has(slug)) groups.set(slug, { slug, name: c.homeBoard?.name ?? null, chats: [] });
    groups.get(slug)!.chats.push(c);
  }
  const none = groups.get(null);
  if (!none) return [...groups.values()];
  groups.delete(null);
  return [...groups.values(), groups.size ? { ...none, name: "No home board" } : none];
}
