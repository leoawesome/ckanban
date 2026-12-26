// The chat's rows from its entries: whose turn, the day marks, the board's news in a row as one, and which row of a ticket is
// its newest (only that one has buttons). No React here, so the tests need no page.
import type { ChatEntry, ChatNews, ChatReminder, ChatReply, ChatSaid, PageTicket } from "../../lib/api";
import { plainPreview } from "../../lib/time";
import { dividerLabel, layoutTurns, type TurnLayout } from "../chat/chatTurns";

/** One ticket in a row: where it is, and its title as the entry had it. */
export interface NamedTicket { key: string; board: string; id: string; title: string }
export type ChatRow = { uuid: string; at: string; layout: TurnLayout; tickets: NamedTicket[] } & (
  | { kind: "user"; e: ChatSaid }
  | { kind: "reply"; e: ChatReply }
  | { kind: "reminder"; e: ChatReminder }
  /** The board's lines that came one after another. */
  | { kind: "news"; list: ChatNews[] });

const named = (t: { board: string; ticketId: string; title: string }): NamedTicket => ({ key: `${t.board}/${t.ticketId}`, board: t.board, id: t.ticketId, title: t.title });

export function chatRows(entries: ChatEntry[], now = Date.now()): ChatRow[] {
  const rows: Omit<ChatRow, "layout">[] = [];
  for (const e of entries) {
    const last = rows.at(-1) as ChatRow | undefined;
    if (e.kind === "news") {
      if (last?.kind === "news") {
        last.list.push(e);
        last.at = e.at;
        // Each ticket once, where its newest line stands.
        last.tickets = [...last.tickets.filter((t) => t.key !== named(e).key), named(e)];
      } else rows.push({ uuid: e.uuid, at: e.at, kind: "news", list: [e], tickets: [named(e)] } as Omit<ChatRow, "layout">);
    } else rows.push({ uuid: e.uuid, at: e.at, kind: e.kind, e, tickets: e.kind === "reply" ? e.tickets.map(named) : [] } as Omit<ChatRow, "layout">);
  }
  const layout = layoutTurns(rows.map((r) => ({ speaker: r.kind === "user" ? "user" : "teammate", at: r.at, reply: r.kind === "reply" })), now);
  return rows.map((r, i) => ({ ...r, layout: i ? layout[i] : { ...layout[i], divider: dividerLabel(r.at, now) } }) as ChatRow);
}

/** The last row that names each ticket. */
export function newestRows(rows: ChatRow[]): Map<string, string> {
  const at = new Map<string, string>();
  for (const r of rows) for (const t of r.tickets) at.set(t.key, r.uuid);
  return at;
}

const ONE: Record<ChatNews["what"], string> = {
  asks: "A ticket has a question for you.", ready: "A ticket is ready to check.", stuck: "A ticket got stuck.", done: "A ticket is done.",
};
const MANY: Record<ChatNews["what"], (n: number) => string> = {
  asks: (n) => `${n} tickets have a question for you.`, ready: (n) => `${n} tickets are ready to check.`,
  stuck: (n) => `${n} tickets got stuck.`, done: (n) => `${n} tickets are done.`,
};
/** What the board says above its tickets. The sentence tells what happened; the rows under it, how it is now. */
export function newsText(list: ChatNews[]): string {
  const newest = new Map(list.map((n) => [`${n.board}/${n.ticketId}`, n.what]));
  const kinds = new Set(newest.values());
  if (newest.size === 1) return ONE[list.at(-1)!.what];
  const [kind] = kinds;
  return kinds.size === 1 ? MANY[kind](newest.size) : `News from ${newest.size} tickets.`;
}

const REPLIES = /<ckanban-replies\s*>([\s\S]*?)<\/ckanban-replies\s*>/g;
/** A reply's words and the answers it suggests: until the server cuts its hidden block out, it stands in the text. */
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
  ({ board: t.board, boardName: "", id: t.id, title: t.title, state: "waiting", status: null, label: null, ask: null, who: null, at: null });

/** A kept line was taken out or replaced (the board's words, `keep_rule` in rust/board/src/chatpage/rules.rs): the reply
 *  says which, so none goes unseen. */
export const ruleChanged = (saved: string) => /^No longer kept: | \(instead of: /m.test(saved);
