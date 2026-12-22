import { boardNeedLabel } from "./appState";
import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { api, COLUMNS, type ChatHit, type Profile, type Ticket, type TicketRow } from "../lib/api";
import { avatarColor, avatarLetter } from "../features/avatar/avatar";
import { mainTicketOf, onBoard } from "../features/family/family";
import { fuzzyMatch, highlightRuns, rankTickets, type Snippet } from "../lib/fuzzy";
import { ChatIcon, CheckIcon, ChevronRightIcon, SearchIcon } from "../components/icons";
import { wordHits } from "../features/chatsearch/chatHits";
import { fullTime, timeAgo } from "../lib/time";
import { Keys } from "../components/KeyHint";
import { usePhone } from "../hooks/usePhone";
import { useFocusTrap, useLayer } from "../lib/layers";
import { useBackdropClose } from "../lib/sheet";
import { namesAction } from "./commandOrder";

export interface CommandAction {
  id: string;
  label: string;
  /** Muted words after the label, e.g. what the action opens. */
  hint?: string;
  /** Keys shown on the right, e.g. ["N"], ["Ctrl", "`"] or ["G", "then", "S"]. */
  keys?: string[];
  icon?: ReactNode;
  /** Listed only once something is typed (filters, columns, themes), so the list stays short when it opens. */
  searchOnly?: boolean;
  run: () => void;
}

type Item =
  | { kind: "ticket"; key: string; row: TicketRow; at: number[]; snippet?: Snippet }
  | { kind: "action"; key: string; action: CommandAction; at: number[] }
  | { kind: "chat"; key: string; hit: ChatHit; at: number[] }
  | { kind: "board"; key: string; profile: Profile; num: number | null; at: number[] };

const GROUP_TITLE = { ticket: "Tickets", chat: "In chats", action: "Actions", board: "Boards" } as const;
const SWITCH = "Switch to ";
const SNIPPET_LABEL = { summary: "Result", body: "Description", pr: "Pull request" } as const;

function Marked({ text, at, offset = 0 }: { text: string; at: number[]; offset?: number }) {
  if (!at.length) return <>{text}</>;
  return <>{highlightRuns(text, at.map((i) => i + offset)).map((r, i) => (r.hit ? <mark key={i}>{r.text}</mark> : <span key={i}>{r.text}</span>))}</>;
}

// The live list has no result summaries; they come from the all-boards rows.
const rowOf = (p: Profile, t: Ticket, summary: string, mainTicket?: { id: string; title: string } | null): TicketRow => ({
  profile: p.slug, profileName: p.name, id: t.id, title: t.title, status: t.status, running: !!t.running, updatedAt: t.updatedAt,
  body: t.body, summary, prUrl: t.prUrl, ...(mainTicket ? { mainTicket } : {}),
});

/**
 * Every board's tickets that aren't Done, kept for the session: the bar shows the last list at once and refreshes it
 * quietly each time it opens. Done tickets (thousands on a big board) are searched on the daemon as the user types.
 */
const openRows = new Map<string, TicketRow[]>();
/** Recent Done searches (query → rows), so typing back or reopening the bar with the same words shows them at once. */
const doneFound = new Map<string, TicketRow[]>();
const DONE_FOUND_MAX = 30;
/** Waits this long after the last key before searching Done on the daemon. */
const SEARCH_WAIT_MS = 180;
/** Recent chat searches (query → answer), as doneFound. */
const chatFound = new Map<string, { hits: ChatHit[]; total: number; indexing: boolean }>();
/** Chat messages listed under the tickets. */
const CHAT_HITS = 8;

const noTickets: TicketRow[] = [];
const noChats = { hits: [], total: 0, indexing: false };

// The request identity changes immediately on typing or retry. Only its own cached
// answer can be shown during the debounce, and late replies cannot update the cache.
function useSearchSource<T>(label: string, cache: Map<string, T>, key: string | null, load: () => Promise<T>, delay = 0) {
  const [attempt, retry] = useState(0);
  const [answer, setAnswer] = useState<{ load: () => Promise<T>; attempt: number; failed: boolean }>();
  useEffect(() => {
    if (key === null) return;
    let live = true;
    const start = () => load().then(data => {
      if (!live) return;
      cache.delete(key);
      cache.set(key, data);
      if (cache.size > DONE_FOUND_MAX) cache.delete(cache.keys().next().value!);
      setAnswer({ load, attempt, failed: false });
    }, () => {
      if (live) setAnswer({ load, attempt, failed: true });
    });
    const timer = delay ? setTimeout(start, delay) : undefined;
    if (!delay) start();
    return () => { live = false; clearTimeout(timer); };
  }, [cache, key, load, delay, attempt]);
  const settled = answer?.load === load && answer.attempt === attempt;
  return { label, data: key === null ? undefined : cache.get(key), pending: key !== null && !settled,
    failed: settled && answer.failed, retry: () => retry(n => n + 1) };
}

/**
 * ⌘K: one box for tickets on every board, board actions and board switching.
 * Tickets on the shown board come from the live list; other boards' open tickets load when the bar opens (kept for
 * the session), and Done tickets on every board come from a search on the daemon a moment after typing.
 */
export function CommandBar({ profiles, current, tickets, needYou, actions, onOpenTicket, onOpenChat, onSwitchBoard, onClose }: {
  profiles: Profile[];
  current: string | null;
  tickets: Ticket[];
  needYou: Map<string, number>;
  actions: CommandAction[];
  onOpenTicket: (board: string, id: string) => void;
  /** Opens a ticket's chat at one message (a hit of the chat search). */
  onOpenChat: (hit: ChatHit, query: string) => void;
  onSwitchBoard: (slug: string) => void;
  onClose: () => void;
}) {
  const [q, setQ] = useState("");
  const [active, setActive] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const box = useRef<HTMLDivElement>(null);
  useLayer(onClose);
  useFocusTrap(box);
  const backdrop = useBackdropClose(onClose);
  const phone = usePhone();

  const query = q.trim();
  const chatQuery = query.length >= 2 ? query : "";
  const open = useSearchSource("open tickets", openRows, "all", api.openTickets);
  const done = useSearchSource("Done tickets", doneFound, query ? `${current ?? ""}\u0000${query.toLowerCase()}` : null,
    useMemo(() => () => api.findDoneTickets(query, current), [query, current]), SEARCH_WAIT_MS);
  const chat = useSearchSource("chats", chatFound, chatQuery.toLowerCase() || null,
    useMemo(() => () => api.chatSearch(chatQuery, CHAT_HITS), [chatQuery]), SEARCH_WAIT_MS);
  const others = open.data;
  const found = done.data ?? noTickets;
  const chats = chat.data ?? noChats;
  const sources = [open, done, chat];
  const pending = sources.some(source => source.pending);
  const failures = sources.filter(source => source.failed);

  const here = profiles.find((p) => p.slug === current) ?? null;
  const rows = useMemo(() => {
    const fetched = [...(others ?? []), ...found];
    const summaries = new Map(fetched.filter((r) => r.profile === current).map((r) => [r.id, r.summary]));
    const held = new Set(tickets.map((t) => t.id));
    const listed = new Set<string>();
    return [
      ...(here ? tickets.map((t) => {
        // A hidden task stands for its main ticket's card; one shown on the board is its own card.
        const main = !onBoard(t) ? mainTicketOf(tickets, t.id) : undefined;
        return rowOf(here, t, summaries.get(t.id) ?? "", main ? { id: main.id, title: main.title } : !onBoard(t) ? null : undefined);
      }) : []),
      // Other boards' open tickets, and Done ones the search found (this board's only when it hasn't loaded them:
      // Done loads in pages).
      ...fetched.filter((r) => {
        const key = `${r.profile}/${r.id}`;
        if ((r.profile === current && held.has(r.id)) || listed.has(key)) return false;
        listed.add(key);
        return true;
      }),
    ];
  }, [here, tickets, others, found, current]);

  const items = useMemo<Item[]>(() => {
    // Tool tickets are found (by query only) but open their main ticket; a tool ticket without one isn't listed.
    const ranked = rankTickets(rows.filter((r) => r.mainTicket !== null && (query || !r.mainTicket)), query, current, query ? 30 : 8);
    const seen = new Set<string>();
    const ticketItems: Item[] = ranked.flatMap(({ row, at, snippet }): Item[] => {
      const shown = row.mainTicket ? { ...row, id: row.mainTicket.id, title: row.mainTicket.title, via: row.title } : row;
      const key = `t:${shown.profile}/${shown.id}`;
      if (seen.has(key)) return [];
      seen.add(key);
      return [{ kind: "ticket", key, row: shown, at: row.mainTicket ? [] : at, snippet: row.mainTicket ? undefined : snippet }];
    }).slice(0, query ? 15 : 8);
    // Keep the list order when nothing is typed; otherwise best match first.
    const matched = <T,>(list: T[], text: (x: T) => string) => {
      const out = list.flatMap((x, i) => {
        const m = fuzzyMatch(text(x), query);
        return m ? [{ x, i, at: m.at, score: m.score }] : [];
      });
      return query ? out.sort((a, b) => a.score - b.score) : out;
    };
    const actionItems: Item[] = matched(query ? actions : actions.filter((a) => !a.searchOnly), (a) => a.label)
      .map(({ x, at }) => ({ kind: "action", key: `a:${x.id}`, action: x, at }));
    const boardItems: Item[] = matched(profiles, (p) => p.name)
      .map(({ x, i, at }) => ({ kind: "board", key: `b:${x.slug}`, profile: x, num: i < 9 ? i + 1 : null, at }));
    const chatItems: Item[] = chatQuery ? chats.hits.map((h) => ({ kind: "chat", key: `c:${h.board}/${h.ticketId}/${h.uuid}`, hit: h, at: wordHits(h.snippet, chatQuery) })) : [];
    // Typing an action's name ("Board settings") lists the actions first, so Enter runs it rather than a ticket.
    if (actionItems.some((a) => a.kind === "action" && namesAction(a.action.label, query))) return [...actionItems, ...ticketItems, ...chatItems, ...boardItems];
    return [...ticketItems, ...chatItems, ...actionItems, ...boardItems];
  }, [query, rows, current, actions, profiles, chats, chatQuery]);

  const at = Math.min(active, Math.max(0, items.length - 1));
  const run = (item: Item | undefined) => {
    if (!item) return;
    onClose();
    if (item.kind === "ticket") onOpenTicket(item.row.profile, item.row.id);
    else if (item.kind === "chat") onOpenChat(item.hit, chatQuery);
    else if (item.kind === "action") item.action.run();
    else onSwitchBoard(item.profile.slug);
  };

  const onKey = (e: React.KeyboardEvent) => {
    // Functional updates: fast repeats land before the next render.
    const last = Math.max(0, items.length - 1);
    if (e.key === "ArrowDown") { e.preventDefault(); setActive((i) => Math.min(last, Math.min(i, last) + 1)); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setActive((i) => Math.max(0, Math.min(i, last) - 1)); }
    else if (e.key === "Home" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); setActive(0); }
    else if (e.key === "End" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); setActive(last); }
    else if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); run(items[at]); }
  };

  const boardName = (slug: string) => profiles.find((p) => p.slug === slug)?.name ?? slug;
  const status = (r: TicketRow) => (r.running && r.status !== "in_progress" ? "Running" : COLUMNS.find((c) => c.id === r.status)?.label ?? r.status);
  const optionId = (item: Item) => `cmd-${item.key.replace(/[^\w-]/g, "_")}`;

  return (
    <div className="overlay cmdbar-overlay" {...backdrop}>
      <div ref={box} className="cmdbar" role="dialog" aria-modal="true" aria-label="Command bar">
        <div className="cmdbar-input">
          <SearchIcon className="icon" />
          <input ref={input} autoFocus value={q} placeholder={phone ? "Search tickets and chats" : "Search tickets and chats on every board, actions and boards…"} aria-label="Search tickets, chats, actions and boards"
            role="combobox" aria-expanded aria-controls="cmdbar-list" aria-autocomplete="list"
            aria-activedescendant={items[at] ? optionId(items[at]) : undefined}
            onChange={(e) => { setQ(e.target.value); setActive(0); }} onKeyDown={onKey} />
          {phone ? <button type="button" className="link-btn cmdbar-cancel" onClick={onClose}>Cancel</button> : <kbd aria-hidden>esc</kbd>}
        </div>
        <div role="status" style={{ overflowY: "auto" }}>
          {failures.map(source => (
            <div className="cmdbar-input" key={source.label} style={{ paddingBlock: "var(--sp-2)", color: "var(--text)" }}>
              <span style={{ flex: 1 }}>Couldn’t {source.data ? "refresh" : "search"} {source.label}.</span>
              <button type="button" className="btn" style={{ minHeight: "var(--tap)" }} aria-label={`Retry searching ${source.label}`}
                onClick={() => { input.current?.focus(); source.retry(); }}>Retry</button>
            </div>
          ))}
          {pending && <div className="cmdbar-input"><span className="spinner" aria-hidden />Searching…</div>}
          {!pending && !chat.failed && chats.indexing && !chats.hits.length && <div className="cmdbar-input">Still reading older chats…</div>}
        </div>
        <div className="cmdbar-list" id="cmdbar-list" role="listbox" aria-label="Results">
          {items.length === 0 && !pending && !failures.length && !chats.indexing && <div className="picker-empty">Nothing matches “{q.trim()}”.</div>}
          {items.map((item, i) => {
            const head = i === 0 || items[i - 1].kind !== item.kind;
            const on = i === at;
            return (
              <Fragment key={item.key}>
                {head && (
                  <div className="cmdbar-group" role="presentation">
                    {GROUP_TITLE[item.kind]}
                    {item.kind === "ticket" && !q.trim() && <span className="cmdbar-group-note">active, most recent first</span>}
                    {item.kind === "chat" && <span className="cmdbar-group-note">{chatNote(chats.total, chats.hits.length, chats.indexing)}</span>}
                  </div>
                )}
                <div id={optionId(item)} role="option" aria-selected={on} className={`cmdbar-item${on ? " active" : ""}`}
                  onMouseMove={() => { if (!on) setActive(i); }} onMouseDown={(e) => e.preventDefault()} onClick={() => run(item)}
                  ref={(el) => { if (el && on) el.scrollIntoView({ block: "nearest" }); }}>
                  {item.kind === "ticket" && (
                    <>
                      <span className="cmdbar-title">
                        <Marked text={item.row.title} at={item.at} />
                        {item.row.via && <span className="cmdbar-snippet"><span className="cmdbar-snippet-label">via</span> {item.row.via}</span>}
                        {item.snippet && (
                          <span className="cmdbar-snippet">
                            <span className="cmdbar-snippet-label">{SNIPPET_LABEL[item.snippet.field]}</span> <Marked text={item.snippet.text} at={item.snippet.at} />
                          </span>
                        )}
                      </span>
                      <span className={`cmdbar-board${item.row.profile === current ? " here" : ""}`}>{item.row.profileName}</span>
                      <span className={`cmdbar-status st-${item.row.running ? "running" : item.row.status}`}>{status(item.row)}</span>
                    </>
                  )}
                  {item.kind === "chat" && (
                    <>
                      <span className="cmdbar-icon" aria-hidden><ChatIcon size={14} /></span>
                      <span className="cmdbar-title">
                        {item.hit.title}
                        <span className="cmdbar-snippet cmdbar-chat-text">
                          <span className="cmdbar-snippet-label">{item.hit.who === "you" ? "You" : "Teammate"}</span> <Marked text={item.hit.snippet} at={item.at} />
                        </span>
                      </span>
                      {/* On a phone the open board's name is left out: the ticket's title gets the room. */}
                      {!(phone && item.hit.board === current) && <span className={`cmdbar-board${item.hit.board === current ? " here" : ""}`}>{boardName(item.hit.board)}</span>}
                      {item.hit.at && <time className="cmdbar-when" dateTime={item.hit.at} title={fullTime(item.hit.at)}>{timeAgo(item.hit.at)}</time>}
                    </>
                  )}
                  {item.kind === "action" && (
                    <>
                      <span className="cmdbar-icon" aria-hidden>{item.action.icon ?? <ChevronRightIcon size={14} />}</span>
                      <span className="cmdbar-title"><Marked text={item.action.label} at={item.at} />{item.action.hint && <span className="cmdbar-hint"> · {item.action.hint}</span>}</span>
                      {item.action.keys && <span className="cmdbar-keys"><Keys keys={item.action.keys} /></span>}
                    </>
                  )}
                  {item.kind === "board" && (
                    <>
                      <span className="profile-avatar" style={{ background: avatarColor(item.profile.slug) }} aria-hidden>{avatarLetter(item.profile.name)}</span>
                      <span className="cmdbar-title"><Marked text={SWITCH + item.profile.name} at={item.at} offset={SWITCH.length} /></span>
                      {!!needYou.get(item.profile.slug) && <span className="need-chip">{boardNeedLabel(needYou.get(item.profile.slug))}</span>}
                      {item.profile.slug === current && <span className="profile-check" aria-label="Current board"><CheckIcon size={14} /></span>}
                      {item.num && <span className="cmdbar-keys"><kbd aria-label={`Key ${item.num}`}>{item.num}</kbd></span>}
                    </>
                  )}
                </div>
              </Fragment>
            );
          })}
        </div>
        <div className="cmdbar-foot">
          <span><kbd>↑</kbd> <kbd>↓</kbd> move</span>
          <span><kbd>↵</kbd> open</span>
          <span><kbd>esc</kbd> close</span>
          <span className="cmdbar-foot-note">Searches tickets (title, description, last result, review link) and what you and your teammate said in their chats, on every board</span>
        </div>
      </div>
    </div>
  );
}

/** The "In chats" header's note: how many messages matched, and whether the first reading of every chat still runs. */
export function chatNote(total: number, shown: number, indexing: boolean): string {
  const count = total > shown ? `${shown} of ${total} messages, newest first` : total === 1 ? "1 message" : `${total} messages, newest first`;
  return indexing ? `${count} · still reading older chats` : count;
}
