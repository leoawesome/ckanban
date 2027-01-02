import { isOwnBoard } from "../lib/ownBoard";
import { boardNeedLabel } from "./appState";
import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { api, COLUMNS, type ChatHit, type InboxItem, type Profile, type Ticket, type TicketRow } from "../lib/api";
import { placeOf, type Place } from "../features/board/columns";
import { avatarColor, avatarLetter } from "../features/avatar/avatar";
import { mainTicketOf, onBoard } from "../features/family/family";
import { bestMatch, highlightRuns, matchTier, rankTickets, type Snippet } from "../lib/fuzzy";
import { ChatIcon, CheckIcon, ChevronDownIcon, ChevronRightIcon, SearchIcon } from "../components/icons";
import { nearHit, wordHits } from "../features/chatsearch/chatHits";
import { fullTime, timeAgo } from "../lib/time";
import { Keys } from "../components/KeyHint";
import { usePhone } from "../hooks/usePhone";
import { useAlertShuts, useFocusTrap, useLayer } from "../lib/layers";
import { useBackdropClose, useKeyboardFit } from "../lib/sheet";
import { afterBackSteps, useBackEntry } from "./backEntry";
import { namesAction } from "./commandOrder";

function initialPositions(label: string, query: string): number[] | null {
  const initials = [...label.toLowerCase().matchAll(/(?<![\p{L}\p{N}])[\p{L}\p{N}]/gu)];
  const q = query.toLowerCase().replace(/\s+/g, "");
  return initials.map(m => m[0]).join("").startsWith(q) ? initials.slice(0, q.length).map(m => m.index!) : null;
}

export interface CommandAction {
  id: string;
  label: string;
  /** Muted words after the label, e.g. what the action opens. */
  hint?: string;
  /** Other words that find it, when the label doesn't have them. */
  words?: string;
  /** Keys shown on the right, e.g. ["N"], ["Ctrl", "`"] or ["G", "then", "S"]. */
  keys?: string[];
  icon?: ReactNode;
  /** Listed only once something is typed (filters, columns, themes), so the list stays short when it opens. */
  searchOnly?: boolean;
  run: () => void;
}

/** A row and where its card sits on its board. */
type PlacedRow = TicketRow & { place: Place; /** Something in it waits on the user. */ waits?: boolean };

type Item =
  | { kind: "ticket"; key: string; row: PlacedRow; at: number[]; snippet?: Snippet }
  /** The rest of the tickets, folded so the chat messages under them are in sight. */
  | { kind: "more"; key: string }
  | { kind: "action"; key: string; action: CommandAction; at: number[] }
  | { kind: "chat"; key: string; hit: ChatHit; at: number[] }
  /** Loads the older chat messages into this row's place. */
  | { kind: "moreChats"; key: string }
  | { kind: "board"; key: string; profile: Profile; num: number | null; at: number[] };

const GROUP_TITLE = { ticket: "Tickets", more: "Tickets", chat: "In chats", moreChats: "In chats", action: "Actions", board: "Boards" } as const;
const SWITCH = "Switch to ";
const SNIPPET_LABEL = { summary: "Result", body: "Description", pr: "Pull request" } as const;

function Marked({ text, at, offset = 0 }: { text: string; at: number[]; offset?: number }) {
  if (!at.length) return <>{text}</>;
  return <>{highlightRuns(text, at.map((i) => i + offset)).map((r, i) => (r.hit ? <mark key={i}>{r.text}</mark> : <span key={i}>{r.text}</span>))}</>;
}

// The live list has no result summaries; they come from the all-boards rows.
const rowOf = (p: Profile, t: Ticket, summary: string, mainTicket?: { id: string; title: string } | null): PlacedRow => ({
  profile: p.slug, profileName: p.name, id: t.id, title: t.title, status: t.status, running: !!t.running, updatedAt: t.updatedAt,
  body: t.body, summary, prUrl: t.prUrl, place: placeOf(t), waits: !!t.attention && t.attention.kind !== "review", ...(mainTicket ? { mainTicket } : {}),
});

/** Where another board's ticket sits, by the board's own rule: `waits` is its Inbox row, `rests` its row there while snoozed. */
const rowPlace = (r: TicketRow, waits: InboxItem | undefined, rests: InboxItem | undefined): Place => placeOf({
  id: r.id, status: r.status, order: 0, running: r.running, attention: waits?.attention, snoozed: rests?.snoozedUntil ? { attention: rests.attention, until: rests.snoozedUntil } : null, tracking: r.tracking ? { on: true } : null,
  ...(r.waitsForRestart ? { outcome: "done", followUp: { dueAt: "", wait: { kind: "restart" } } } : {}),
  ...(r.restsAtLimit ? { outcome: "limit", limit: { auto: true } } : {}),
  // The server already said that the family's work counts for this ticket.
  ...(r.familyWorks ? { main: true, familyWorking: 1, stepsRunning: 1 } : {}),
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
/** Tickets listed above the chat messages, until "More tickets" is picked. Fewer on a phone: its keyboard takes half the screen. */
const TICKETS_OVER_CHATS = 5, TICKETS_OVER_CHATS_PHONE = 2;
/** A chat search asks again this often while the daemon still reads older chats. */
const INDEXING_WAIT_MS = 3000;

/** Chat messages after "More messages": the most the daemon sends. */
const CHAT_HITS_MORE = 50;
/** The words a result was opened with: opened again soon, the bar has them back, selected, to try the next result. In memory only. */
const KEEP_WORDS_MS = 10 * 60_000;
let keptWords: { text: string; at: number } | null = null;

const noTickets: TicketRow[] = [];
const noInbox: InboxItem[] = [];
const noChats = { hits: [], total: 0, indexing: false };

// The request identity changes immediately on typing or retry. Only its own cached
// answer can be shown during the debounce, and late replies cannot update the cache.
function useSearchSource<T>(label: string, cache: Map<string, T>, key: string | null, load: () => Promise<T>, delay = 0) {
  const [attempt, retry] = useState(0);
  const [answer, setAnswer] = useState<{ load: () => Promise<T>; attempt: number; failed: boolean; refresh?: () => void }>();
  useEffect(() => {
    if (key === null) return;
    let live = true;
    const start = () => load().then(data => {
      if (!live) return;
      cache.delete(key);
      cache.set(key, data);
      if (cache.size > DONE_FOUND_MAX) cache.delete(cache.keys().next().value!);
      setAnswer({ load, attempt, failed: false, refresh: () => start() });
    }, () => {
      if (live) setAnswer({ load, attempt, failed: true });
    });
    const timer = delay ? setTimeout(start, delay) : undefined;
    if (!delay) start();
    return () => { live = false; clearTimeout(timer); };
  }, [cache, key, load, delay, attempt]);
  const settled = answer?.load === load && answer.attempt === attempt;
  return { label, data: key === null ? undefined : cache.get(key), pending: key !== null && !settled,
    refresh: settled ? answer.refresh : undefined,
    // A retry changes the attempt, but the last failure still belongs to these words.
    failed: answer?.load === load && answer.failed, retry: () => { if (settled) retry(n => n + 1); } };
}

const inFlight = new Map<string, ReturnType<typeof api.chatSearch>>();

/** The chat search for what is typed (2 letters or more): one wait and one cache for ⌘K and the board's chat line.
 *  `more`: up to CHAT_HITS_MORE messages, asked for at once. */
function useChatSearch(text: string, more = false, pause = false) {
  const trimmed = text.trim();
  const query = trimmed.length >= 2 ? trimmed : "";
  const limit = more ? CHAT_HITS_MORE : CHAT_HITS;
  const key = limit + "\u0000" + query.toLowerCase();
  const load = useMemo(() => () => {
    // The board line and the open bar can ask for the same words together.
    const request = inFlight.get(key) ?? api.chatSearch(query, limit).finally(() => inFlight.delete(key));
    inFlight.set(key, request);
    return request;
  }, [key, query, limit]);
  const source = useSearchSource(more ? "older chat messages" : "chats", chatFound, query ? key : null,
    load, more ? 0 : SEARCH_WAIT_MS);
  // Each successful answer supplies a fresh callback, even if indexing stayed true.
  // Reuse the settled attempt so its rows stay available while the answer is on the way.
  const refresh = source.refresh;
  useEffect(() => {
    if (pause || !refresh || !source.data?.indexing) return;
    const timer = setTimeout(refresh, INDEXING_WAIT_MS);
    return () => clearTimeout(timer);
  }, [pause, refresh, source.data?.indexing]);
  return { query, ...source };
}

/**
 * One line under the board's search: how many chat messages, on every board, have the typed words. A click opens ⌘K
 * with them. No line without a match, or when the chat search fails (⌘K has its Retry).
 * `none`: the board has no ticket for it. The line then says so (the tiles are folded) and always has its button, to the
 * chats or else to the search over all boards, which forgives typing mistakes; without words only the sentence.
 */
export function ChatLine({ text, className = "", none, onOpen, paused = false }: {
  text: string; className?: string; onOpen: () => void; paused?: boolean;
  /** `filtered`: a tag or filter is on too. `clear`: phones, where the tiles' "Clear filters" is folded away. */
  none?: { filtered: boolean; clear?: () => void };
}) {
  const { data, failed } = useChatSearch(text, false, paused);
  const indexing = !!data?.indexing;
  const total = failed ? 0 : data?.total ?? 0;
  const reading = !failed && indexing;
  return (
    <div className={none || total || reading ? className : "sr-only"}>
      {/* Outside the live region: a screen reader hears "0 tickets match" from the board's own line. */}
      {none && (
        <span className="none-found">
          {text ? <>No tickets here match <span className="none-word">“<b title={text}>{text}</b>”</span>{none.filtered && " with this filter"}</> : "No tickets match this filter"}
        </span>
      )}
      <span role="status">
        {(total > 0 || (none && text)) && (
          <button type="button" className="link-btn chat-line" onClick={onOpen}>
            {total > 0 ? <><ChatIcon size={14} />{total} chat message{total === 1 ? "" : "s"} on all boards</> : "Search all boards"}
          </button>
        )}
        {reading && <span>{total > 0 ? "still reading older chats" : "Still reading older chats"}</span>}
      </span>
      {none?.clear && <button type="button" className="link-btn chat-line" onClick={none.clear}>{text ? "Clear search" : "Clear filters"}</button>}
    </div>
  );
}

/**
 * ⌘K: one box for tickets on every board, board actions and board switching.
 * Tickets on the shown board come from the live list; other boards' open tickets load when the bar opens (kept for
 * the session), and Done tickets on every board come from a search on the daemon a moment after typing.
 */
export function CommandBar({ profiles, current, tickets, inbox = noInbox, snoozed = noInbox, needYou, actions, initial = "", onOpenTicket, onOpenChat, onSwitchBoard, onClose }: {
  profiles: Profile[];
  current: string | null;
  tickets: Ticket[];
  /** Every board's tickets that wait on the user, without the snoozed ones: other boards' rows take Need me from it. */
  inbox?: InboxItem[];
  /** The snoozed ones: other boards' rows take Tracking from it. */
  snoozed?: InboxItem[];
  needYou: Map<string, number>;
  actions: CommandAction[];
  /** Words typed before it opened (the board's search). */
  initial?: string;
  /** `task`: a task of `id` without a card of its own, to open over it. */
  onOpenTicket: (board: string, id: string, task?: string) => void;
  /** Opens a ticket's chat at one message (a hit of the chat search). */
  onOpenChat: (hit: ChatHit, query: string) => void;
  onSwitchBoard: (slug: string) => void;
  onClose: () => void;
}) {
  const [kept] = useState(() => (!initial && keptWords && Date.now() - keptWords.at < KEEP_WORDS_MS ? keptWords.text : ""));
  const [q, setQ] = useState(initial || kept);
  const [active, setActive] = useState<{ index: number; key?: string; keyboard?: boolean }>({ index: 0 });
  const [allTickets, setAllTickets] = useState(false);
  const [moreChats, setMoreChats] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const overlay = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLDivElement>(null);
  useLayer(onClose);
  useFocusTrap(box);
  useKeyboardFit(overlay, box);
  useEffect(() => {
    keptWords = null;
    // Words that came along: typing goes on after them. Kept ones: typing replaces them.
    if (kept) input.current?.select();
    else input.current?.setSelectionRange(initial.length, initial.length);
  }, []);
  const backdrop = useBackdropClose(onClose);
  const phone = usePhone();
  useBackEntry(phone, onClose);
  useAlertShuts(onClose);

  const query = q.trim();
  const open = useSearchSource("open tickets", openRows, "all", api.openTickets);
  const done = useSearchSource("Done tickets", doneFound, query ? `${current ?? ""}\u0000${query.toLowerCase()}` : null,
    useMemo(() => () => api.findDoneTickets(query, current), [query, current]), SEARCH_WAIT_MS);
  const older = useChatSearch(moreChats ? q : "", true);
  const chat = useChatSearch(older.data ? "" : q);
  const chatQuery = older.query || chat.query;
  const others = open.data;
  const found = done.data ?? noTickets;
  const chats = older.data ?? chat.data ?? noChats;
  // Not every message is listed: a row loads more, once; after that only another word helps (at most 2 a ticket come).
  const chatsCut = chats.total > chats.hits.length;
  const canLoadChats = chatsCut && !older.data && chats.hits.length >= CHAT_HITS;
  const shownChat = older.data ? older : chat;
  const sources = [open, done, shownChat];
  const pending = sources.some(source => source.pending);
  // The older messages have their own row to wait in.
  const failures = (older.data ? sources : [...sources, older]).filter(source => source.failed);

  const here = profiles.find((p) => p.slug === current) ?? null;
  const rows = useMemo<PlacedRow[]>(() => {
    const fetched = [...(others ?? []), ...found];
    const summaries = new Map(fetched.filter((r) => r.profile === current).map((r) => [r.id, r.summary]));
    const held = new Set(tickets.map((t) => t.id));
    const listed = new Set<string>();
    const waiting = new Map(inbox.map((i) => [`${i.profile}/${i.id}`, i]));
    const resting = new Map(snoozed.map((i) => [`${i.profile}/${i.id}`, i]));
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
      }).map((r) => {
        const asks = waiting.get(`${r.profile}/${r.id}`);
        return { ...r, place: rowPlace(r, asks, resting.get(`${r.profile}/${r.id}`)), waits: !!asks && asks.attention?.kind !== "review" };
      }),
    ];
  }, [here, tickets, others, found, current, inbox, snoozed]);

  const items = useMemo<Item[]>(() => {
    // Tool tickets are found by query only and open over their main ticket; a tool ticket without one isn't listed.
    const ranked = rankTickets(rows.filter((r) => r.mainTicket !== null && (query || !r.mainTicket)), query, current, query ? 30 : 8);
    // One row a feature: its best match, a task or the main ticket itself.
    const seen = new Set<string>();
    const listed: Item[] = ranked.flatMap(({ row, at, snippet }): Item[] => {
      const feature = `${row.profile}/${row.mainTicket?.id ?? row.id}`;
      if (seen.has(feature)) return [];
      seen.add(feature);
      if (phone && snippet) snippet = { ...snippet, ...nearHit(snippet.text, snippet.at, 6) };
      return [{ kind: "ticket", key: `t:${row.profile}/${row.id}`, row, at, snippet }];
    }).slice(0, query ? 15 : 8);
    // An action or a board with the typed words.
    let real = !!ranked.length && !ranked[0].loose;
    // Keep the list order when nothing is typed; otherwise best match first.
    const matched = <T,>(list: T[], text: (x: T) => string, words?: (x: T) => string | undefined) => {
      const out = list.flatMap((x, i) => {
        const also = words?.(x);
        // Found by its other words: nothing in the label is marked.
        const m = also && namesAction(also, query) ? { score: bestMatch(also, query)?.score ?? 0, at: [] } : bestMatch(text(x), query);
        if (!m) return [];
        // Initials count even when the greedy fuzzy match picked a letter inside an earlier word.
        const loose = !!query && matchTier(m.score) === 2;
        const initials = loose ? initialPositions(text(x), query) : null;
        if (!loose || initials) real = true;
        return [{ x, i, at: initials ?? m.at, score: m.score, loose: loose && !initials }];
      });
      return query ? out.sort((a, b) => a.score - b.score) : out;
    };
    const commands = matched(query ? actions : actions.filter((a) => !a.searchOnly), (a) => a.label, (a) => a.words);
    const boards = matched(profiles, (p) => p.name);
    // Scattered letters in any group wait for all searches so rows never replace each other under the pointer.
    const fallback = !real && !pending && !chats.hits.length;
    const actionItems: Item[] = commands.filter(m => !m.loose || fallback)
      .map(({ x, at }) => ({ kind: "action", key: `a:${x.id}`, action: x, at }));
    const boardItems: Item[] = boards.filter(m => !m.loose || fallback)
      .map(({ x, i, at }) => ({ kind: "board", key: `b:${x.slug}`, profile: x, num: i < 9 && !x.lessUsed ? i + 1 : null, at }));
    const chatItems: Item[] = chatQuery ? chats.hits.map((h) => {
      const marks = wordHits(h.snippet, chatQuery);
      const { text, at } = phone ? nearHit(h.snippet, marks) : { text: h.snippet, at: marks };
      return { kind: "chat", key: `c:${h.board}/${h.ticketId}/${h.uuid}`, hit: phone ? { ...h, snippet: text } : h, at };
    }) : [];
    if (chatItems.length && canLoadChats) chatItems.push({ kind: "moreChats", key: "more-chats" });
    const shown = ranked[0]?.loose && !fallback ? [] : listed;
    // Typing an action's name ("Board settings") lists the actions first, so Enter runs it rather than a ticket. They
    // take the room of some tickets, and the ones that don't have the name go last, so a chat message stays in sight.
    const named = actionItems.filter((a) => a.kind === "action" && (namesAction(a.action.label, query) || namesAction(a.action.words ?? "", query)));
    const withChats = chatItems.length > 0 || shownChat.pending;
    const first = Math.max(1, (phone ? TICKETS_OVER_CHATS_PHONE : TICKETS_OVER_CHATS) - named.length);
    // Folded while the chat search runs too: with no chat message the rest simply joins below.
    const ticketItems: Item[] = !allTickets && withChats && shown.length > first
      ? [...shown.slice(0, first), { kind: "more", key: "more" }] : shown;
    if (named.length) {
      return withChats ? [...named, ...ticketItems, ...chatItems, ...actionItems.filter((a) => !named.includes(a)), ...boardItems]
        : [...actionItems, ...ticketItems, ...boardItems];
    }
    return [...ticketItems, ...chatItems, ...actionItems, ...boardItems];
  }, [query, rows, current, actions, profiles, chats, canLoadChats, chatQuery, pending, shownChat.pending, allTickets, phone]);

  // Remember the selected result through a refresh. A removed row (including More)
  // gives its place to the row now at that position.
  const foundAt = active.key ? items.findIndex(item => item.key === active.key) : -1;
  const at = foundAt >= 0 ? foundAt : Math.min(active.index, Math.max(0, items.length - 1));
  const selected = items[at]?.key;
  if (active.index !== at || ((active.key || chats.indexing) && active.key !== selected)) {
    setActive({ index: at, key: selected });
  }
  useEffect(() => {
    if (!active.keyboard) return;
    const list = box.current?.querySelector(".cmdbar-list");
    if (list && !active.index) list.scrollTop = 0;
    else list?.querySelector(".cmdbar-item.active")?.scrollIntoView({ block: "nearest" });
  }, [active]);
  const select = (index: number) => setActive({ index, key: items[index]?.key });
  const run = (item: Item | undefined) => {
    if (!item) return;
    // The first of the added tickets takes this row's place, so it is the one selected.
    if (item.kind === "more") { select(items.indexOf(item)); setAllTickets(true); return; }
    // The first of the older messages takes this row's place, as above.
    if (item.kind === "moreChats") {
      select(items.indexOf(item));
      if (older.failed) older.retry();
      setMoreChats(true);
      return;
    }
    if (query && (item.kind === "ticket" || item.kind === "chat")) keptWords = { text: q, at: Date.now() };
    onClose();
    // On a phone the pick runs once this window's Back step is gone, or that step would stay behind under the ticket or
    // page it opens.
    const open = (go: () => void) => (phone ? afterBackSteps(go) : go());
    if (item.kind === "ticket") {
      const { profile, id, mainTicket } = item.row;
      open(() => (mainTicket ? onOpenTicket(profile, mainTicket.id, id) : onOpenTicket(profile, id)));
    }
    else if (item.kind === "chat") open(() => onOpenChat(item.hit, chatQuery));
    else if (item.kind === "action") open(item.action.run);
    else open(() => onSwitchBoard(item.profile.slug));
  };

  const onKey = (e: React.KeyboardEvent) => {
    // Functional updates: fast repeats land before the next render.
    const last = Math.max(0, items.length - 1);
    if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); run(items[at]); return; }
    const move = (index: number) => ({ index, key: items[index]?.key, keyboard: true });
    if (e.key === "ArrowDown") setActive(i => move(Math.min(last, i.index + 1)));
    else if (e.key === "ArrowUp") setActive(i => move(Math.max(0, i.index - 1)));
    else if (e.key === "Home" && (e.metaKey || e.ctrlKey)) setActive(move(0));
    else if (e.key === "End" && (e.metaKey || e.ctrlKey)) setActive(move(last));
    else return;
    e.preventDefault();
  };

  // A chat of a ticket on a teammate's own board: that board isn't among `profiles`.
  const [ownBoards, setOwnBoards] = useState<Profile[]>([]);
  const ownFound = chats.hits.some((h) => isOwnBoard(h.board));
  useEffect(() => { if (ownFound) api.profiles(true).then(setOwnBoards, () => {}); }, [ownFound]);
  const boardName = (slug: string) => [...profiles, ...ownBoards].find((p) => p.slug === slug)?.name ?? (isOwnBoard(slug) ? "" : slug);
  const works = (r: PlacedRow) => r.running && r.place !== "done";
  // A task has no card in Need me: one that is only waiting to be checked is in review.
  const checked = (r: PlacedRow) => !!r.mainTicket && r.place === "review" && !r.waits;
  const status = (r: PlacedRow) => works(r) && r.status !== "in_progress" ? "Running" : checked(r) ? "In review"
    : r.place === "tracking" ? "Tracking" : COLUMNS.find((c) => c.id === r.place)?.label ?? r.place;
  const optionId = (item: Item) => `cmd-${item.key.replace(/[^\w-]/g, "_")}`;

  return (
    <div ref={overlay} className="overlay cmdbar-overlay" {...backdrop}>
      <div ref={box} className="cmdbar" role="dialog" aria-modal="true" aria-label="Command bar">
        <div className="cmdbar-input">
          {pending ? <span className="spinner" aria-hidden /> : <SearchIcon className="icon" />}
          <input ref={input} autoFocus value={q} placeholder={phone ? "Search tickets and chats" : "Search tickets and chats on every board, actions and boards…"} aria-label="Search tickets, chats, actions and boards"
            role="combobox" aria-expanded aria-controls="cmdbar-list" aria-autocomplete="list"
            aria-activedescendant={items[at] ? optionId(items[at]) : undefined}
            onChange={(e) => { setQ(e.target.value); setActive({ index: 0 }); setAllTickets(false); setMoreChats(false); }} onKeyDown={onKey} />
          {phone ? <button type="button" className="link-btn cmdbar-cancel" onClick={onClose}>Cancel</button> : <kbd aria-hidden>esc</kbd>}
        </div>
        <div role="status" className="sr-only">{pending && "Searching…"}</div>
        <div className="cmdbar-list" id="cmdbar-list" role="listbox" aria-label="Results">
          {items.length === 0 && !pending && !failures.length && !chats.indexing && <div className="picker-empty">Nothing matches “{q.trim()}”.</div>}
          {items.map((item, i) => {
            const head = i === 0 || GROUP_TITLE[items[i - 1].kind] !== GROUP_TITLE[item.kind];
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
                  onMouseMove={() => { if (!on) select(i); }} onMouseDown={(e) => e.preventDefault()} onClick={() => run(item)}>
                  {item.kind === "ticket" && (
                    <>
                      <span className="cmdbar-title">
                        <Marked text={item.row.title} at={item.at} />
                        {item.row.mainTicket && <span className="cmdbar-snippet"><span className="cmdbar-snippet-label">Task of</span> {item.row.mainTicket.title}</span>}
                        {item.snippet && (
                          <span className="cmdbar-snippet">
                            <span className="cmdbar-snippet-label">{SNIPPET_LABEL[item.snippet.field]}</span> <Marked text={item.snippet.text} at={item.snippet.at} />
                          </span>
                        )}
                      </span>
                      <span className={`cmdbar-board${item.row.profile === current ? " here" : ""}`}>{item.row.profileName}</span>
                      <span className={`cmdbar-status st-${works(item.row) ? "running" : checked(item.row) ? "checked" : item.row.place}`}>{status(item.row)}</span>
                    </>
                  )}
                  {item.kind === "more" && (
                    <>
                      <span className="cmdbar-icon" aria-hidden><ChevronDownIcon size={14} /></span>
                      <span className="cmdbar-title">More tickets</span>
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
                  {item.kind === "moreChats" && (
                    <>
                      <span className="cmdbar-icon" aria-hidden>{older.pending ? <span className="spinner" /> : <ChevronDownIcon size={14} />}</span>
                      <span className="cmdbar-title">{older.pending ? "Searching…" : "More messages"}</span>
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
                {item.kind === "chat" && chatsCut && !canLoadChats && !chats.indexing && GROUP_TITLE[items[i + 1]?.kind] !== GROUP_TITLE.chat && (
                  <div className="cmdbar-group" role="presentation"><span className="cmdbar-group-note">Add a word to narrow it down</span></div>
                )}
              </Fragment>
            );
          })}
        </div>
        <div role="status" className="cmdbar-notes">
          {failures.map(source => (
            <div className="cmdbar-note" key={source.label}>
              <span>Couldn’t {source.data ? "refresh" : "search"} {source.label}.</span>
              <button type="button" className="btn" disabled={source.pending} aria-label={`Retry searching ${source.label}`}
                onClick={() => { input.current?.focus(); source.retry(); }}>Retry</button>
            </div>
          ))}
          {!shownChat.failed && chats.indexing && !chats.hits.length && <div className="cmdbar-note">Still reading older chats…</div>}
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
