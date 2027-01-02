import type { BadgeReader } from "../schedules/jobBadges";
import {
  DndContext, DragOverlay, KeyboardSensor, PointerSensor, useDroppable, useSensor, useSensors, type DragEndEvent, type DragOverEvent, type DragStartEvent, type Over, type KeyboardCoordinateGetter,
} from "@dnd-kit/core";
import { SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { BOARD_COLUMNS, type Status, type Ticket } from "../../lib/api";
import { Card } from "./Card";
import { boardColumnOf, dropOrder, groupByColumn, leadFirst, leavesTracking, placeLabel, regroupByColumn, restsAtLimit, staysPut, waitsForRestart, type Place } from "./columns";
import { waitsWhereItWorks } from "./needMe";
import { TrackingRow, useTrackingOpen, type TrackDrop } from "./TrackingRow";
import { isOwnAction } from "../helper/sounds";
import type { ProviderId } from "../../lib/models";
import { playMove } from "./arrivals";
import { reducedMotion } from "../../lib/motion";
import { useCardTabs } from "../../hooks/useCardTabs";
import { ChatIcon, CheckIcon, CollapseIcon, PlusIcon, SparkIcon } from "../../components/icons";
import { usePhone } from "../../hooks/usePhone";
import { toast } from "../../components/toast";
import { useCardWindow, WINDOW_MIN } from "../../hooks/useCardWindow";
import { shipLeaveMs, snapLeaving, tokenMs } from "../ship/shipFx";
import { collision, GHOST, isTile, onBoard, tileNear } from "./dropTarget";
import { SteadyDrop } from "./steadyDrop";
import { keepQuietTiles, quietTiles, type QuietTile } from "./quietTiles";

const COLLAPSED_KEY = "ckanban.collapsedColumns";

function readCollapsed(): Set<Status> {
  try {
    return new Set(JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? "[]"));
  } catch {
    return new Set();
  }
}

/**
 * The columns folded to a narrow strip (saved in this browser): the column's own button and ⌘K both change it. Done
 * starts folded on every load: its cards load only once it is opened.
 */
export function useCollapsedColumns() {
  const [temporary, setTemporary] = useState<Status | null>(null);
  const [collapsed, setCollapsed] = useState(() => readCollapsed().add("done"));
  useEffect(() => {
    try {
      localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...collapsed]));
    } catch {}
  }, [collapsed]);
  const setColumnCollapsed = (id: Status, v: boolean) => {
    if (temporary === id) setTemporary(null);
    setCollapsed((s) => {
      const next = new Set(s);
      if (v) next.add(id);
      else next.delete(id);
      return next;
    });
  };
  return { collapsed, setColumnCollapsed, temporary, setTemporary };
}

interface Props {
  tickets: Ticket[];
  /** The board's default AI: the column hints name it ("Codex interviews you…"). Missing: Claude. */
  ai?: ProviderId;
  /** The board's usual teammate (its default): Backlog shows a face only for another one. */
  usual?: string;
  /** The board's tickets haven't loaded yet: grey placeholder cards, no counts and no "empty" texts. */
  loading?: boolean;
  onOpen: (id: string) => void;
  /** A Need me card's button (Reply, Answer…): opens the ticket to write in it. */
  onAnswer: (id: string) => void;
  onMove: (id: string, status: Status, order: number) => void;
  onAdd: (status: Status) => void;
  /** Turn Tracking only on or off: a drop on the Tracking row, Bring back, or a tracked card dropped on Need me. */
  onTrack?: (id: string, on: boolean) => void;
  /** A pending daemon restart holds queued tickets. */
  restartPending?: boolean;
  /** A search or filter is active (empty columns say "no match" instead of the usual hint). */
  filtered?: boolean;
  /** The board's slug: cards waiting on the usage limit get "Continue now" and the auto-continue toggle. */
  slug?: string;
  /** The board's one-time scheduled jobs: "N scheduled" on the cards that scheduled them. */
  jobs?: BadgeReader;
  /** That chip was clicked: open Schedules → Upcoming for the ticket. */
  onOpenJobs?: (ticketId: string) => void;
  /** A search found a main ticket through one of its tool tickets: main ticket id to that tool ticket's title. */
  via?: Map<string, string>;
  /** Folded columns (useCollapsedColumns). */
  collapsed: Set<Status>;
  temporary: Status | null;
  setTemporary: (id: Status | null) => void;
  onCollapse: (id: Status, v: boolean) => void;
  /**
   * Phones, while a search or filter is on: every ticket the board shows unfiltered (and Done's cards not loaded yet),
   * for the "N of M match" line at the top of each column, and Clear search or Clear filters. lead: the card whose id was searched in
   * full: it comes first in its tile, and its tile opens.
   */
  filter?: { hasWords: boolean; incomplete?: boolean; lead?: string | null; key: string; all: Ticket[]; doneMore: number; clear: () => void };
  /** 📌 Pin (true) or unpin a ticket (the card's pin button). */
  onPin?: (id: string, on: boolean) => void;
  /** Show only this tag. */
  onTag?: (tag: string) => void;
  /** Done loads in pages: `more` cards aren't loaded yet (counted in its badge), loadMore fetches the next page. */
  done?: DonePaging;
  /** Drawn at the top of Backlog's list, above its cards (a new board's Get started checklist). */
  backlogTop?: ReactNode;
  /** Ideas in it, for the phone's closed Backlog tile. */
  suggested?: number;
}

/** Done's cards not loaded yet, and how to load the next page. */
export interface DonePaging { more: number; loading: boolean; loadMore: () => void }

/** Card props shared down the columns. */
interface CardCtx {
  limit?: { slug: string; onError: (msg: string) => void }; jobs?: BadgeReader; onOpenJobs?: (ticketId: string) => void; via?: Map<string, string>;
  usual?: string;
  /** 📌 Pin (true) or unpin a ticket: the card's pin button. */
  onPin?: (id: string, on: boolean) => void;
  /** Need me's Mark done button: move the ticket to the top of Done. */
  onDone?: (id: string) => void;
  onAnswer: (id: string) => void;
  /** A click on a card's tag shows only that tag (computers: on a phone a missed tap would filter instead of open). */
  onTag?: (tag: string) => void;
  /** The Tracking row's Bring back or Unsnooze button. */
  onBack?: (id: string) => void;
}

/** What a screen reader says on every card, after its title and status (also how to move between cards). */
const CARD_HELP = "Arrow keys or J and K move between cards in a tile, H and L between tiles. Enter opens the ticket. " +
  "Tab reaches the card's buttons, and Escape comes back to the card. To move the card, press Space, then the arrow keys, then Space to drop it or Escape to cancel.";

/**
 * Drag with the mouse, or focus a card: Enter opens it, Space picks it up (arrows move, Space drops, Esc cancels).
 * One Tab stop per card: Tab enters its chips only once the card has focus (cardTabs.ts). Screen readers hear the
 * title as its name and the status lines plus CARD_HELP as its description.
 */
const SortableCard = memo(function SortableCard({ ticket, onOpen, queued, held, ctx, need = false }: { ticket: Ticket; onOpen: (id: string) => void; queued?: number; held?: boolean; ctx: CardCtx; need?: boolean }) {
  const column = boardColumnOf(ticket);
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: ticket.id,
    // column: the tile it shows in (Need me holds cards of other statuses), for the drop rules (Board onDragEnd).
    data: { status: ticket.status, column },
    // A list item, not a button: the card holds its own buttons and links (pin, follow-up, job chip), which a button
    // would flatten for screen readers. Space picks it up and Enter opens it as before (aria-roledescription "card").
    attributes: { role: "listitem" },
  });
  // Claude moved it here: the card travels from where it was (arrivals.ts).
  const node = useRef<HTMLDivElement | null>(null);
  useCardTabs(node);
  const a11y = useId();
  useLayoutEffect(() => {
    playMove(ticket.id, node.current?.querySelector<HTMLElement>(":scope > .card") ?? null);
  }, [ticket.id, column]);
  // Leaving for Done (marked by App's live updates and useCardMoves): the shipping moment plays a copy of the card
  // (ship/shipFx.ts), taken before it is removed.
  useLayoutEffect(() => {
    const el = node.current;
    return () => snapLeaving(ticket.id, el);
  }, [ticket.id]);
  // Stable for the memoised Card: it redraws only when its ticket or the board's card props change.
  const id = ticket.id;
  const open = useCallback(() => onOpen(id), [onOpen, id]);
  const ctxPin = ctx.onPin;
  const pin = useMemo(() => ctxPin && ((on: boolean) => ctxPin(id, on)), [ctxPin, id]);
  const ctxDone = ctx.onDone;
  const ctxAnswer = ctx.onAnswer;
  const ctxBack = ctx.onBack;
  // It waits for the restart by itself: there is no Tracking only or snooze to take off.
  const still = waitsForRestart(ticket) && !comesBack(ticket);
  const back = useMemo(() => (column === "tracking" && !still && ctxBack ? () => ctxBack(id) : undefined), [column, still, ctxBack, id]);
  const asks = need || waitsWhereItWorks(ticket, column);
  const act = useMemo(() => (asks ? { open: () => ctxAnswer(id), done: ctxDone ? () => ctxDone(id) : undefined } : undefined), [asks, ctxAnswer, ctxDone, id]);
  return (
    <div
      ref={(n) => { setNodeRef(n); node.current = n; }}
      className="sortable-card"
      style={{ transform: CSS.Transform.toString(transform), transition, opacity: isDragging ? 0.35 : 1 }}
      {...attributes}
      {...listeners}
      aria-roledescription="card"
      aria-labelledby={`${a11y}-title`}
      aria-describedby={[`${a11y}-turn`, `${a11y}-turn-time`, `${a11y}-line`, `${a11y}-facts`, `${a11y}-meta`, attributes["aria-describedby"]].join(" ")}
      data-ticket={ticket.id}
      onKeyDown={(e) => {
        if (e.key === "Enter" && e.target === e.currentTarget) {
          e.preventDefault();
          onOpen(ticket.id);
          return;
        }
        listeners?.onKeyDown?.(e);
      }}
    >
      <Card a11yId={a11y} ticket={ticket} onClick={open} queued={queued} held={held}
        limit={ctx.limit} jobs={ctx.jobs} onOpenJobs={ctx.onOpenJobs} via={ctx.via?.get(ticket.id)} onOpenTicket={onOpen}
        onPin={pin} need={act} onBack={back} onTag={ctx.onTag} usual={ctx.usual} />
    </div>
  );
});

/** The same array as last time while its items are the same (ids for the drag and drop list: a new array redraws every card). */
function useSameArray<T>(next: T[]): T[] {
  const ref = useRef(next);
  const prev = ref.current;
  if (prev !== next && (prev.length !== next.length || prev.some((x, i) => x !== next[i]))) ref.current = next;
  return ref.current;
}

/** Need me's empty state is its calm row (NeedClear), so it has no empty text here. */
type Hinted = Exclude<Status, "review">;
const EMPTY_HINT: Record<Hinted, string> = {
  backlog: "No parked ideas. Press N or + to add one.",
  planning: "Drop a card here and a teammate asks its questions first",
  ready: "Drop a card here and a teammate starts working on it",
  in_progress: "Drop a card here and a teammate starts working on it (queued if all slots are busy)",
  done: "Nothing finished yet",
};

/** A phone's empty tiles: what the tile is for, in phone words (desktop keeps EMPTY_HINT). */
const PHONE_EMPTY: Record<Hinted, { title: string; text?: string }> = {
  backlog: { title: "No parked ideas", text: "Save ideas here for later. Nothing runs until you start one." },
  planning: { title: "Nothing in planning", text: "A teammate asks you its questions about a ticket here before it starts." },
  ready: { title: "Nothing running", text: "Started tickets run here while a teammate works on them." },
  in_progress: { title: "Nothing running", text: "Started tickets run here while a teammate works on them." },
  done: { title: "Nothing finished yet" },
};
const PHONE_EMPTY_ICON: Record<Hinted, ReactNode> = {
  backlog: <PlusIcon size={20} />, planning: <ChatIcon size={20} />, ready: <SparkIcon size={20} />, in_progress: <SparkIcon size={20} />,
  done: <CheckIcon size={20} />,
};

/** What dropping a dragged card on each tile does (the big drop labels while dragging). */
const DROP_SAYS: Record<Status, string> = {
  backlog: "Park it. Nothing runs.",
  planning: "A teammate asks you its questions first",
  ready: "A teammate starts the work",
  in_progress: "A teammate starts the work, or queues it",
  review: "Cards come here when a teammate needs you",
  done: "Finished",
};

/** Cards outside Need me that wait for the user, in words: "1 waits for you". */
const waitWords = (n: number): string => (n ? `${n} ${n === 1 ? "waits" : "wait"} for you` : "");

/** The small words beside a tile's count. */
const TILE_HINT: Partial<Record<Status, string>> = {
  backlog: "Nothing runs",
  planning: "talking with you",
  review: "answer, check or unblock",
};

/** Placeholder cards per column while the board loads (Backlog, Planning, In Progress, Need me, Done). */
const PLACEHOLDERS: Record<Status, number> = { backlog: 3, planning: 2, ready: 0, in_progress: 2, review: 2, done: 3 };
const CLAUDE_TAG = "A teammate starts by itself when a card is here";
/** Done's newest cards shown while the tile is folded ("See all" opens the paged list). */
export const DONE_PEEK = 5;
/** How long a card that left Need me on its own leaves its "moved to Planning" trace. */
const TRACE_MS = 2500;
/** The three small tiles a phone shows as counts under Need me and In progress; a tap opens one's list. */
const PHONE_MINIS: Status[] = ["planning", "backlog", "done"];
/** The user picked or folded a tile during this search: it opens none by itself any more. */
const BY_USER = "by user";

/**
 * The end of Done's loaded cards: once it scrolls into view (the tile open), the next page loads (20 a page,
 * donePaging.ts). It is watched again after each page, so a short page that still shows it loads the next one too.
 */
function MoreDone({ paging, loaded }: { paging: DonePaging; loaded: number }) {
  const ref = useRef<HTMLDivElement>(null);
  const { loadMore, loading } = paging;
  useEffect(() => {
    const el = ref.current;
    if (!el || loading || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) loadMore();
    }, { rootMargin: "300px" });
    io.observe(el);
    return () => io.disconnect();
  }, [loadMore, loading, loaded]);
  return (
    <div ref={ref} className="done-more">
      {loading
        ? Array.from({ length: 2 }, (_, i) => <div key={i} className="card skeleton-card" aria-hidden><i /><i /><i /></div>)
        : <button className="btn ghost small show-all" onClick={loadMore}>Show more ({paging.more} left)</button>}
    </div>
  );
}

const NO_QUEUE: Ticket[] = [];
/** A local day's start, for Done's "N today". */
const todayStart = () => { const d = new Date(); d.setHours(0, 0, 0, 0); return d.toISOString(); };

/** A card that left Need me on its own (answered): its faded "moved to Planning" line, for TRACE_MS. */
interface Trace { id: string; title: string; to: Place; expires: number }

/**
 * Need me with nothing waiting, and In Progress with nothing running or queued, fold to one calm row. When the last card
 * leaves, the full tile stays until that card's shipping moment has played (Need me's "moved to" trace keeps it open by
 * itself), then shrinks softly to the row; when a card arrives the row grows softly back to the full tile.
 * Returns whether to show the row, and a ref for the tile so the change starts from the tile's height.
 */
function useCalmRow(on: boolean, empty: boolean, count: number, loading: boolean) {
  const prev = useRef(count);
  const [holding, setHolding] = useState(false);
  useLayoutEffect(() => {
    if (!on) return;
    // A board that loads has no card that just left, also right after another board's cards.
    if (loading) {
      prev.current = 0;
      return setHolding(false);
    }
    const had = prev.current > 0;
    prev.current = count;
    if (count > 0) return setHolding(false);
    if (!had) return;
    setHolding(true);
    const t = setTimeout(() => setHolding(false), shipLeaveMs());
    return () => clearTimeout(t);
  }, [on, count, loading]);
  const clear = on && empty && !holding;
  const tile = useRef<HTMLElement | null>(null);
  const fullHeight = useRef(0);
  const rowHeight = useRef(0);
  useLayoutEffect(() => {
    const el = tile.current;
    if (!on || !el) return;
    const grow = (from: number) => {
      if (!from || reducedMotion() || typeof el.animate !== "function") return;
      const to = el.offsetHeight;
      if (from === to) return;
      el.style.overflow = "hidden";
      const a = el.animate([{ height: `${from}px` }, { height: `${to}px` }], { duration: tokenMs("--dur-slow", 240), easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" });
      a.onfinish = a.oncancel = () => { el.style.overflow = ""; };
    };
    if (!clear) {
      // A card arrived on the calm row: grow from the row's height to the full tile.
      const from = rowHeight.current;
      rowHeight.current = 0;
      if (from && count > 0) grow(from);
      // The full tile's height just before it folds (by then it holds only its header, and a "moved to" trace if any).
      fullHeight.current = count === 0 ? el.offsetHeight : 0;
      return;
    }
    rowHeight.current = el.offsetHeight;
    const from = fullHeight.current;
    fullHeight.current = 0;
    grow(from);
  }, [on, clear, holding, empty, count]);
  return { clear, tile };
}

function Column({ id, label, hint, claude, tickets, queue = NO_QUEUE, held = false, onOpen, onAdd, collapsed, onCollapse, filtered, incomplete, loading, ctx, phone = false, done, match, dragId = null, takesBack, top, traces, waitsElsewhere = false, worksElsewhere = false, noMatch = false, lead, slug, quiet = false, lit = false }: {
  /** The board shown: folded Done asks for its first cards once per board. */
  slug?: string;
  id: Status; label: string; hint: string; claude: boolean; tickets: Ticket[]; loading: boolean;
  /** Need me only: a card in another tile waits for the user, so the calm row doesn't say that nothing does. */
  waitsElsewhere?: boolean;
  /** In Progress only: a card in Need me works (its run or its tasks), so the calm row doesn't say that nothing does. */
  worksElsewhere?: boolean;
  /** In Progress only: tickets waiting their turn on the folder, in start order. */
  queue?: Ticket[];
  /** A pending daemon restart holds the queue. */
  held?: boolean;
  onOpen: (id: string) => void; onAdd: (s: Status) => void;
  collapsed: boolean; onCollapse: (v: boolean) => void; filtered: boolean; incomplete?: boolean; ctx: CardCtx; phone?: boolean;
  /** Done only: its paging. */
  done?: DonePaging;
  /** Phones while filtering: the column's count before the filter, and Clear search or Clear filters. */
  match?: { hasWords: boolean; total: number; clear: () => void };
  /** The dragged card would land here if it were let go now. */
  lit?: boolean;
  /** The card being dragged: a windowed column keeps it drawn, and every tile shows its drop label. */
  dragId?: string | null;
  /** Need me only: a drop here brings the dragged card back from Tracking; what then ends ("The snooze ends"). */
  takesBack?: string;
  /** Drawn at the top of the list, above the cards. */
  top?: ReactNode;
  /** Need me only: cards that just left it on their own. */
  traces?: Trace[];
  /** A search found no card here: the tile folds to its header, so matches elsewhere come up the page. */
  noMatch?: boolean;
  /** Need me and In Progress, while loading: empty when last seen here (quietTiles.ts), so its low row waits, not grey cards. */
  quiet?: boolean;
  /** In Progress only: the searched card's id, drawn above the rest when it is in the queue. */
  lead?: string | null;
}) {
  // Need me takes no drops but a tracked card's (it turns Tracking only off): it is a view of what waits on you, with no
  // status to give a card. It is still measured, so a
  // card let go over it stays put (Board onDragEnd) and its hidden cards are known to be out of sight (dropTarget.ts).
  const { setNodeRef } = useDroppable({ id: `col:${id}`, data: { status: id, column: id } });
  const noDrop = id === "review" && !takesBack;
  const isOver = lit && !noDrop;
  const all = [...tickets, ...queue];
  const needYou = id === "review" ? 0 : all.filter((t) => t.attention).length;
  // Done counts the cards it hasn't loaded yet too.
  const more = done?.more ?? 0;
  const count = all.length + more;
  const total = `${count} ${count === 1 ? "ticket" : "tickets"}${queue.length ? `, ${queue.length} queued` : ""}`;
  const countLabel = needYou > 0 ? `${total}, ${needYou} ${needYou === 1 ? "needs" : "need"} you` : total;
  // Only Backlog has its own +: elsewhere N and New ticket add one.
  const canAdd = id === "backlog";
  // Folded Done peeks at its newest cards; the rest load page by page once "See all" opens it.
  const peek = id === "done" && collapsed;
  const shown = peek ? tickets.slice(0, DONE_PEEK) : tickets;
  // Folded Done with no card loaded asks for its first page once per board (20 cards), so it can show its newest few; the rest
  // load only from "See all". Thousands of Done tickets never load at once.
  const asked = useRef(false);
  useEffect(() => { asked.current = false; }, [slug]);
  const loadFirst = done?.loadMore;
  const needFirst = peek && !loading && !filtered && tickets.length === 0 && more > 0 && !done?.loading;
  useEffect(() => {
    if (!needFirst || asked.current || !loadFirst) return;
    asked.current = true;
    loadFirst();
  }, [needFirst, loadFirst]);
  // A long Done list draws only the cards in view (useCardWindow.ts); a phone's tiles grow with the page instead.
  const bodyRef = useRef<HTMLDivElement | null>(null);
  // Filtering can shrink a long list and clamp its scroll position before clear.
  const unfilteredTop = useRef(0);
  useLayoutEffect(() => {
    if (!filtered && bodyRef.current) bodyRef.current.scrollTop = unfilteredTop.current;
  }, [filtered]);
  const windowed = id === "done" && !collapsed && !loading && !phone && shown.length > WINDOW_MIN;
  const shownIds = useSameArray(useMemo(() => shown.map((t) => t.id), [shown]));
  const win = useCardWindow(bodyRef, shownIds, windowed, dragId);
  const drawn = windowed ? shown.slice(win.start, win.end) : shown;
  // "See all" pressed from the keyboard is gone once the list opens: focus goes to the first card it didn't show.
  const seeAll = useRef<Set<string> | null>(null);
  useLayoutEffect(() => {
    const before = seeAll.current;
    if (!before) return;
    const body = bodyRef.current;
    const focus = document.activeElement;
    const waiting = !focus || focus === document.body || (!!body?.contains(focus) && focus.matches(".sortable-card"));
    if (collapsed || !body || !waiting) { seeAll.current = null; return; }
    const last = shownIds.findLastIndex((x) => before.has(x));
    const next = shownIds[last + 1];
    // Its page may still be loading: hold the last card shown until then, unless the user moves on.
    const el = [...body.querySelectorAll<HTMLElement>(":scope > .sortable-card")].find((c) => c.dataset.ticket === (next ?? shownIds[last]));
    if (!el) return;
    if (next) seeAll.current = null;
    if (el === focus) return;
    el.focus({ preventScroll: true });
    el.scrollIntoView({ block: "nearest", inline: "nearest" });
  });
  // The searched card leads the tile from the queue too, with its place in line still on it.
  const leadAt = lead ? queue.findIndex((t) => t.id === lead) : -1;
  const queueCard = (t: Ticket, i: number) => <SortableCard key={t.id} ticket={t} onOpen={onOpen} queued={i + 1} held={held} ctx={ctx} />;
  const sortIds = useSameArray(useMemo(() => leadFirst([...drawn, ...queue], leadAt < 0 ? null : lead).map((t) => t.id), [drawn, queue, lead, leadAt]));
  // The count bumps when a card arrives.
  const countRef = useRef<HTMLSpanElement>(null);
  const lastCount = useRef(count);
  useEffect(() => {
    // One or two more, not a whole board loading in. Done's count bumps with the shipping moment instead (ship/).
    const grew = id !== "done" && count > lastCount.current && count - lastCount.current <= 2;
    lastCount.current = count;
    if (grew && !reducedMotion()) countRef.current?.animate?.([{ transform: "scale(1)" }, { transform: "scale(1.15)" }, { transform: "scale(1)" }], { duration: 200, easing: "ease-out" });
  }, [count]);
  const empty = !loading && !incomplete && count === 0 && !traces?.length;
  // Need me and In Progress fold to a calm row when empty (not while a search filters them).
  const calm = useCalmRow(id === "review" || id === "in_progress", empty && !filtered, count, loading);
  const tileRef = (n: HTMLElement | null) => { setNodeRef(n); calm.tile.current = n; };
  const unknown = loading || (incomplete && id === "done" && !count);
  const countBadge = (
    <span ref={countRef} data-ship-count={id === "done" || undefined} className="count tile-count" role="img"
      title={unknown ? undefined : countLabel} aria-label={unknown ? `${label}, loading` : countLabel}>
      {unknown ? "·" : count}
    </span>
  );
  const today = id === "done" && !unknown ? tickets.filter((t) => (t.doneAt || t.updatedAt) >= todayStart()).length : 0;
  // Cards that wait for the user outside Need me (a message to send while the run goes on) are said in words.
  const waits = unknown ? "" : waitWords(needYou);
  const resting = id === "in_progress" ? tickets.filter(restsAtLimit).length : 0;
  const queued = queue.length ? `+${queue.length} queued` : "";
  const small = id === "in_progress" ? queued || (waits ? "" : resting ? `${resting} resting` : count ? "working now" : "")
    // Only loaded Done cards are known: while every one of them finished today and more pages wait, the true number may be
    // higher, so say "20+ today" rather than undercount.
    : id === "done" ? (today ? `${today}${today === tickets.length && more > 0 ? "+" : ""} today` : "Finished") : TILE_HINT[id];
  const dragging = !!dragId;
  const drop = dragging && (
    <div className={`tile-drop${noDrop ? " no-drop" : ""}`} aria-hidden>
      {/* Sticks to the tile's visible top, so a tall tile scrolled under the header still says what a drop does. */}
      <div className="tile-drop-label"><b>{noDrop ? "Not a drop spot" : takesBack ? "Drop here: back in Need me" : `Move to ${label}`}</b><span>{takesBack ?? DROP_SAYS[id]}</span></div>
    </div>
  );
  if (quiet) {
    // The height of the calm row it most likely becomes, so the tiles below stay where they are.
    return (
      <section ref={tileRef} className={`column tile col-${id} calm-clear ${id === "review" ? "need-clear" : "run-clear"}`} aria-label={label} aria-busy>
        <div className="need-clear-row quiet-wait" aria-hidden><i /><i /></div>
      </section>
    );
  }
  if (calm.clear && id === "in_progress") {
    // Nothing running or queued: one calm row on the blue tile (also when In Progress was folded). It stays a drop
    // target: while a card is dragged it grows into the usual drop area.
    return (
      <section ref={tileRef} className={`column tile col-in_progress calm-clear run-clear ${isOver ? "over" : ""}${dragging ? " drag-on" : ""}`} aria-label={label}>
        <div className="need-clear-row" role="status">
          {!worksElsewhere && <span className="run-clear-count" aria-hidden>0</span>}
          <span className="need-clear-title">{worksElsewhere ? "Nothing else running" : "Nothing running"}</span>
          <span className="need-clear-hint">{label}</span>
        </div>
        {drop}
      </section>
    );
  }
  if (calm.clear) {
    // Nothing waits for the user: one calm row (also when Need me was folded), still showing the drop label while dragging.
    return (
      <section ref={tileRef} className={`column tile col-review calm-clear need-clear${isOver ? " over" : ""}${dragging ? " drag-on" : ""}`} aria-label={label}>
        <div className="need-clear-row" role="status">
          <span className="need-clear-ok" aria-hidden><CheckIcon size={16} /></span>
          <span className="need-clear-title">{waitsElsewhere ? "Nothing else needs you" : "Nothing needs you"}</span>
          {!waitsElsewhere && <span className="need-clear-hint">All clear</span>}
        </div>
        {drop}
      </section>
    );
  }
  if (collapsed && !peek) {
    // Folded tile: its count and name in one row, still a drop target; click to open.
    return (
      <section ref={tileRef} className={`column tile collapsed col-${id} ${claude ? "claude-zone" : ""} ${isOver ? "over" : ""}${dragging ? " drag-on" : ""}`}>
        <button className="column-strip" onClick={() => onCollapse(false)} title={`Expand ${label}`} aria-label={unknown ? `Expand ${label}` : `Expand ${label}, ${countLabel}`}>
          {countBadge}
          <span className="column-strip-title">{label}</span>
        </button>
        {drop}
      </section>
    );
  }
  return (
    <section ref={tileRef} className={`column tile col-${id} ${claude ? "claude-zone" : ""} ${isOver ? "over" : ""}${peek ? " collapsed peek" : ""}${dragging ? " drag-on" : ""}${noMatch ? " no-match" : ""}`}
      aria-label={label} aria-busy={loading || undefined}>
      <header className="column-head tile-head">
        {countBadge}
        {/* The column's hint is the title's tooltip. */}
        <h2 className="column-title" title={claude ? `${hint}. ${CLAUDE_TAG}` : hint}>{label}</h2>
        {(waits || small) && <small className="tile-hint">{waits && <span className="tile-waits">{waits}</span>}{waits && small && ", "}{small}</small>}
        <span className="spacer" />
        {!phone && !peek && (
          <button className="icon-btn tiny column-collapse" title={`Collapse ${label}`} aria-label={`Collapse ${label}`} onClick={() => onCollapse(true)}>
            <CollapseIcon />
          </button>
        )}
        {canAdd ? (
          <button className="icon-btn" title={`Add to ${label}`} aria-label={`Add ticket to ${label}`} onClick={() => onAdd(id)}><PlusIcon /></button>
        ) : null}
      </header>
      {!noMatch && <SortableContext items={sortIds} strategy={verticalListSortingStrategy}>
        <div ref={bodyRef} onScroll={filtered ? undefined : (e) => { unfilteredTop.current = e.currentTarget.scrollTop; }}
          className={windowed ? "column-body windowed" : "column-body"} role="list" aria-label={`${label} tickets`}>
          {match && !loading && (
            <div className="col-filter-bar">
              <span>{incomplete ? label : `${count} of ${match.total} match`}</span>
              <button className="link-btn" onClick={match.clear}>{match.hasWords ? "Clear search" : "Clear filters"}</button>
            </div>
          )}
          {!loading && top}
          {loading && Array.from({ length: PLACEHOLDERS[id] }, (_, i) => <div key={i} className="card skeleton-card" aria-hidden><i /><i /><i /></div>)}
          {win.top > 0 && <div className="card-spacer" aria-hidden style={{ height: win.top, flex: "none" }} />}
          {leadAt >= 0 && queueCard(queue[leadAt], leadAt)}
          {drawn.map((t) => (
            <SortableCard key={t.id} ticket={t} onOpen={onOpen} ctx={ctx} need={id === "review"} />
          ))}
          {win.bottom > 0 && <div className="card-spacer" aria-hidden style={{ height: win.bottom, flex: "none" }} />}
          {traces?.map((t) => (
            <div key={t.id} className="need-trace" role="status">
              <span className="need-trace-title">{t.title}</span> moved to {placeLabel(t.to)}
            </div>
          ))}
          {queue.length > (leadAt < 0 ? 0 : 1) && <div className="queue-sep" title="These start in this order as the folder frees up">Queued</div>}
          {queue.map((t, i) => (i === leadAt ? null : queueCard(t, i)))}
          {peek && !loading && count > shown.length && (
            <button className="link-btn tile-more" onClick={(e) => {
              // detail 0: pressed with Enter or Space (a mouse click counts from 1), so only then does the keyboard move on.
              if (e.detail === 0) seeAll.current = new Set(shownIds);
              onCollapse(false);
            }}>See all {count}</button>
          )}
          {!peek && !loading && done && more > 0 && <MoreDone paging={done} loaded={tickets.length} />}
          {/* Need me and In Progress, empty: only while the last card's shipping moment plays (just the header), then their calm row. */}
          {empty && phone && id !== "review" && id !== "in_progress" && (
            <div className="col-empty">
              <div className="col-empty-icon" aria-hidden>{PHONE_EMPTY_ICON[id]}</div>
              <div className="col-empty-title">{PHONE_EMPTY[id].title}</div>
              {PHONE_EMPTY[id].text && <div className="col-empty-text">{PHONE_EMPTY[id].text}</div>}
              {id === "backlog" && <button className="btn primary" onClick={() => onAdd(id)}>New ticket</button>}
            </div>
          )}
          {empty && !phone && id !== "review" && id !== "in_progress" && (
            <div className={claude ? "column-drop-hint" : "column-empty"}>{EMPTY_HINT[id]}</div>
          )}
        </div>
      </SortableContext>}
      {drop}
    </section>
  );
}

/**
 * A phone's small tile (Planning, Backlog, Done): its count, its name and how many cards wait for the user, as one button that opens its list under the row.
 * While a card is dragged it is the tile's drop spot (`mini:` id, so it doesn't clash with the open list's tile).
 */
function MiniTile({ id, label, count, unknown, needYou, suggested, open, onPick, dragging, lit }: {
  id: Status; label: string; count: number; unknown: boolean; needYou: number; suggested: number; open: boolean; onPick: () => void; dragging: boolean; lit: boolean;
}) {
  const { setNodeRef } = useDroppable({ id: `mini:${id}`, data: { status: id, column: id } });
  return (
    <button ref={setNodeRef} className={`bento-mini col-${id}${open ? " on" : ""}${lit ? " over" : ""}${dragging ? " drag-on" : ""}`} aria-pressed={open}
      aria-label={`${label}${unknown ? "" : `, ${count}`}${needYou ? `, ${waitWords(needYou)}` : ""}${suggested ? `, ${suggested} suggested` : ""}`} onClick={onPick}>
      <span className="tile-count" data-ship-count={id === "done" || undefined} aria-hidden>{unknown ? "·" : count}</span>
      <span className="bento-mini-label" aria-hidden>{dragging ? `Move to ${label}` : label}</span>
      {!dragging && !unknown && needYou > 0 && <span className="tile-waits" aria-hidden>{waitWords(needYou)}</span>}
      {!dragging && !unknown && suggested > 0 && <span className="tile-suggested" aria-hidden>{suggested} suggested</span>}
    </button>
  );
}

// Keyboard: ←/→ jump to the next tile that takes a drop (top of its list; a tile that takes none is skipped), ↑/↓ move within the tile.
const keyboardCoordinates: KeyboardCoordinateGetter = (event, args) => {
  if (event.code !== "ArrowLeft" && event.code !== "ArrowRight") return sortableKeyboardCoordinates(event, args);
  const rect = args.context.collisionRect;
  if (!rect) return undefined;
  const tiles = [...document.querySelectorAll<HTMLElement>(".board .column")];
  const cols = tiles.map((c) => c.getBoundingClientRect());
  const mid = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  const at = cols.findIndex((c) => mid.x >= c.left && mid.x <= c.right && mid.y >= c.top && mid.y <= c.bottom);
  const step = event.code === "ArrowRight" ? 1 : -1;
  let to = at + step;
  while (tiles[to]?.querySelector(":scope > .tile-drop.no-drop")) to += step;
  const next = cols[to];
  if (at < 0 || !next) return undefined;
  event.preventDefault();
  // A short tile (calm Need me or In Progress, folded Tracking) is aimed at its middle: 70px down the card would already
  // lie on the next tile.
  return { x: next.left + (next.width - rect.width) / 2, y: next.height < 140 + rect.height ? next.top + (next.height - rect.height) / 2 : next.top + 70 };
};

/** Phones: the small tile left open, kept while the Board tab is closed (Ask or Team unmount it). Per board, this tab only. */
const phoneSpot: { slug?: string; open: Status | null } = { open: null };

const POINTER_PHONE = { activationConstraint: { delay: 300, tolerance: 8 } };
const POINTER_DESKTOP = { activationConstraint: { distance: 5 } };
const KEYBOARD_OPTIONS = {
  coordinateGetter: keyboardCoordinates,
  keyboardCodes: { start: ["Space"], cancel: ["Escape"], end: ["Space"] },
};
const ACCESSIBILITY = { screenReaderInstructions: { draggable: CARD_HELP } };
// Tiles scroll by themselves while a card is dragged near their top or bottom edge.
const AUTO_SCROLL = { threshold: { x: 0, y: 0.15 }, acceleration: 12 };
/** A drop spot with the tile it belongs to, for keeping the drop on the tile the user aimed at (steadyDrop.ts). */
type DropAim = { tile: string | null; over: Over };
const aimOf = (over: Over | null): DropAim | null =>
  over ? { over, tile: (over.data.current as { column?: string } | undefined)?.column ?? (isTile(over.id) ? String(over.id) : null) } : null;
/** The drop spot of the tile that takes the drop, also when the drop is on one of its cards: that tile is lit. */
const litBy = (aim: DropAim | null | undefined): string | null => (aim ? (isTile(aim.over.id) ? String(aim.over.id) : `col:${aim.tile}`) : null);
/** The tile a drop at this spot on screen goes to, by the same rule as `collision`: under it or just beside it. */
const tileAt = (p: { x: number; y: number }): string | null => {
  if (!onBoard(p)) return null;
  const tiles = [...document.querySelectorAll(".board .column, .board .bento-mini")].map((el) => ({ el, rect: el.getBoundingClientRect() }));
  return /\bcol-(\w+)/.exec(tileNear(p, tiles)?.el.className ?? "")?.[1] ?? null;
};
/** A drop on Need me brings this card back: it is on Tracking only or snoozed and isn't there already. */
const comesBack = (t: Ticket): boolean => (!!t.tracking?.on || !!t.snoozed) && t.status !== "done" && boardColumnOf(t) !== "review";
/**
 * What the Tracking row does with a dragged card: takes it, unless it is there, is Done (Done cards stay in Done), is a
 * task (its menu has no Tracking only either) or is tracked already and only works in In Progress now.
 */
const trackDrop = (t: Ticket): TrackDrop => {
  const at = boardColumnOf(t);
  return at === "tracking" ? "here" : t.status === "done" || t.tool || (t.tracking?.on && at !== "review") ? "no" : "take";
};

/** Is the spot on the phone's small tiles (Planning, Backlog, Done)? */
const onMinis = (p: { x: number; y: number }) => {
  const r = document.querySelector(".board .bento-minis")?.getBoundingClientRect();
  return !!r && p.x >= r.left && p.x <= r.right && p.y >= r.top && p.y <= r.bottom;
};

export function Board({ tickets, loading = false, onOpen, onAnswer, onMove, onAdd, onTrack, filtered = false, restartPending = false, slug, jobs, onOpenJobs, via, collapsed, temporary, setTemporary, onCollapse: setColumnCollapsed, filter, onPin, onTag, done, backlogTop, suggested = 0, usual }: Props) {
  const phone = usePhone();
  const tagRef = useRef(onTag);
  tagRef.current = onTag;
  const canTag = !!onTag;
  // The latest onPin and onMove, so the cards' context doesn't change on every render.
  const pinRef = useRef(onPin);
  pinRef.current = onPin;
  const canPin = !!onPin;
  // Columns whose cards didn't change keep their list (columns.ts), so their cards and drag lists stay as they were.
  const lastGroups = useRef<Map<Place, Ticket[]> | null>(null);
  const byColumn = useMemo(() => (lastGroups.current = regroupByColumn(tickets, lastGroups.current)), [tickets]);
  const doneRef = useRef<(id: string) => void>();
  doneRef.current = (id: string) => {
    const t = tickets.find((x) => x.id === id);
    if (!t) return;
    const order = dropOrder(t, "done", (byColumn.get("done") ?? []).filter((x) => x.id !== id), 0);
    if (order !== null) onMove(id, "done", order);
  };
  const trackRef = useRef(onTrack);
  trackRef.current = onTrack;
  const answerRef = useRef(onAnswer);
  answerRef.current = onAnswer;
  const ctx = useMemo(() => ({
    limit: slug ? { slug, onError: (msg: string) => toast(msg, { tone: "error" }) } : undefined, jobs, onOpenJobs, via, usual,
    onPin: canPin ? (id: string, on: boolean) => pinRef.current?.(id, on) : undefined,
    onDone: (id: string) => doneRef.current?.(id),
    onAnswer: (id: string) => answerRef.current(id),
    onTag: phone || !canTag ? undefined : (tag: string) => tagRef.current?.(tag),
    onBack: (id: string) => trackRef.current?.(id, false),
  }), [slug, jobs, onOpenJobs, via, canPin, usual, phone, canTag]);
  // Options kept the same object between draws: new ones would give dnd-kit new sensors, and every card would redraw.
  const sensors = useSensors(
    // Phones: long-press picks a card up, so a swipe still scrolls the board.
    useSensor(PointerSensor, phone ? POINTER_PHONE : POINTER_DESKTOP),
    // Enter is kept for opening the card, so only Space picks up / drops.
    useSensor(KeyboardSensor, KEYBOARD_OPTIONS),
  );
  const [dragId, setDragId] = useState<string | null>(null);
  // While filtering on a phone: each column's count before the filter (In Progress with its queue, Done with its unloaded cards).
  const allTickets = filter?.all;
  const totals = useMemo(() => {
    if (!allTickets) return null;
    const by = groupByColumn(allTickets);
    return (id: Status) => (by.get(id)?.length ?? 0) + (id === "in_progress" ? by.get("ready")?.length ?? 0 : 0) + (id === "done" ? filter?.doneMore ?? 0 : 0);
  }, [allTickets, filter?.doneMore]);
  // The cards fade in when the first load lands (not on later moves).
  const [fadeIn, setFadeIn] = useState(false);
  const wasLoading = useRef(loading);
  useEffect(() => {
    if (wasLoading.current && !loading) {
      setFadeIn(true);
      const t = setTimeout(() => setFadeIn(false), 400);
      wasLoading.current = loading;
      return () => clearTimeout(t);
    }
    wasLoading.current = loading;
  }, [loading]);

  // A card that leaves Need me by itself (answered, so it goes back to Planning) leaves a short trace, so it doesn't
  // vanish from under the pointer. Cards the user dragged out leave none.
  const lastColumn = useRef<Map<string, Place> | null>(null);
  const dropped = useRef<string | null>(null);
  const [traces, setTraces] = useState<Trace[]>([]);
  useEffect(() => {
    const now = new Map<string, Place>();
    for (const [col, list] of byColumn) for (const t of list) now.set(t.id, col === "ready" ? "in_progress" : col);
    const prev = lastColumn.current;
    lastColumn.current = now;
    if (!prev || loading) return;
    const left: Trace[] = [];
    const expires = Date.now() + TRACE_MS;
    for (const [id, col] of prev) {
      const to = now.get(id);
      if (col !== "review" || !to || to === "review" || to === "done" || id === dropped.current) continue;
      // The user turned Tracking only on here: its own message already says where the card went.
      if (to === "tracking" && isOwnAction(`${slug}/${id}`)) continue;
      left.push({ id, to, expires, title: tickets.find((t) => t.id === id)?.title ?? "" });
    }
    dropped.current = null;
    setTraces((ts) => {
      if (!ts.length) return left.length ? left : ts;
      const kept = ts.filter((t) => now.get(t.id) === t.to);
      return left.length ? [...kept, ...left] : kept.length === ts.length ? ts : kept;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [byColumn]);

  // Board refreshes must not cancel expiry and leave transparent rows in the layout.
  const firstExpiry = traces[0]?.expires;
  useEffect(() => {
    if (!firstExpiry) return;
    const timer = setTimeout(() => {
      const cutoff = Math.max(Date.now(), firstExpiry);
      setTraces((ts) => ts.filter((t) => t.expires > cutoff));
    }, Math.max(0, firstExpiry - Date.now()));
    return () => clearTimeout(timer);
  }, [firstExpiry]);

  // The drop goes to the tile the user aimed at, not one the board scrolled under a still finger (steadyDrop.ts).
  const steady = useRef<SteadyDrop<DropAim> | null>(null);
  const [lit, setLit] = useState<string | null>(null);
  const unwatch = useRef<(() => void) | null>(null);
  const phoneRef = useRef(phone);
  phoneRef.current = phone;
  // Phones: no edge scrolling while the finger is on the small tiles, so the one under it stays put for the drop.
  const autoScroll = useMemo(() => ({
    ...AUTO_SCROLL,
    canScroll: () => {
      const at = steady.current?.at;
      return !(phoneRef.current && at && onMinis(at));
    },
  }), []);
  const endDrag = () => {
    unwatch.current?.();
    unwatch.current = null;
    setDragId(null);
    setLit(null);
  };
  useEffect(() => () => unwatch.current?.(), []);
  const onDragStart = (e: DragStartEvent) => {
    unwatch.current?.();
    const s = (steady.current = new SteadyDrop<DropAim>());
    const start = e.activatorEvent as Partial<PointerEvent>;
    setDragId(String(e.active.id));
    // A keyboard drag has no pointer: a mouse that moves meanwhile says nothing about the drop.
    if (typeof start.clientX !== "number" || typeof start.clientY !== "number") return;
    s.move({ x: start.clientX, y: start.clientY });
    const move = (ev: PointerEvent) => {
      const at = { x: ev.clientX, y: ev.clientY };
      s.move(at, tileAt(at));
      setLit(litBy(s.aim));
    };
    const scroll = () => s.scroll();
    window.addEventListener("pointermove", move, { passive: true });
    document.addEventListener("scroll", scroll, { capture: true, passive: true });
    unwatch.current = () => {
      window.removeEventListener("pointermove", move);
      document.removeEventListener("scroll", scroll, { capture: true });
    };
  };
  // Phones: once a card is picked up the finger moves the card, not the page. The browser would start to scroll at the
  // first move and end the drag. The listener is there before the touch starts (a phone ignores one added during it).
  const boardRef = useRef<HTMLElement>(null);
  const picked = useRef(false);
  picked.current = !!dragId;
  useEffect(() => {
    const el = boardRef.current;
    if (!phone || !el) return;
    const hold = (e: TouchEvent) => { if (picked.current && e.cancelable) e.preventDefault(); };
    el.addEventListener("touchmove", hold, { passive: false });
    return () => el.removeEventListener("touchmove", hold);
  }, [phone]);
  const onDragOver = (e: DragOverEvent) => {
    steady.current?.over(aimOf(e.over));
    setLit(litBy(steady.current?.aim));
  };

  const onDragEnd = (e: DragEndEvent) => {
    endDrag();
    const { active } = e;
    // Let go on the top bar, a message or the bottom bar: nothing, also when the tile behind it was the last one aimed at.
    const at = steady.current?.at;
    const over = at && !onBoard(at) ? null : steady.current ? steady.current.drop(aimOf(e.over))?.over : e.over;
    steady.current = null;
    if (!over) return;
    const ticket = tickets.find((t) => t.id === active.id);
    if (!ticket) return;
    const data = over.data.current as { status?: Status; column?: Place } | undefined;
    // The Tracking row turns Tracking only on; Need me takes only a tracked or snoozed card, which comes back (its cards
    // have other statuses; there is no status to give one).
    if (data?.column === "tracking") {
      if (trackDrop(ticket) === "take") onTrack?.(ticket.id, true);
      return;
    }
    if (data?.column === "review") {
      if (comesBack(ticket)) onTrack?.(ticket.id, false);
      return;
    }
    const from = boardColumnOf(ticket);
    if (staysPut(ticket, data?.column)) return;
    // A tracked or snoozed card that works in In Progress keeps its status there, so a drop in the same tile changes nothing.
    if ((ticket.tracking?.on || ticket.snoozed) && from === data?.column && ticket.status !== data.status) return;
    let targetStatus = data?.status ?? ticket.status;
    // A card shown in another tile than its status: the tile wins.
    if (data?.column && data.column !== targetStatus && targetStatus !== "ready") targetStatus = data.column;
    // Only Claude puts a ticket in progress: a card dropped on In Progress joins the queue
    // (at the front when dropped on a running card, else at the end) and starts when a slot is free.
    const queueDrop = targetStatus === "in_progress" && ticket.status !== "in_progress";
    if (queueDrop) targetStatus = "ready";
    const list = (byColumn.get(targetStatus) ?? []).filter((t) => t.id !== ticket.id);
    let index = queueDrop && !isTile(over.id) ? 0 : list.length;
    if (!queueDrop && !isTile(over.id)) {
      const overIndex = list.findIndex((t) => t.id === over.id);
      if (overIndex >= 0) {
        const originalList = byColumn.get(targetStatus) ?? [];
        const movingDown = ticket.status === targetStatus &&
          originalList.findIndex((t) => t.id === ticket.id) < originalList.findIndex((t) => t.id === over.id);
        index = movingDown ? overIndex + 1 : overIndex;
      }
    }
    // Pinned cards keep the top of the column: the order is worked out among the unpinned ones (columns.ts).
    // A tracked or snoozed card dropped on its own status's tile still leaves the Tracking row, also when its order stays.
    const leaves = leavesTracking(ticket, targetStatus);
    const order = dropOrder(ticket, targetStatus, list, index) ?? (leaves ? ticket.order : null);
    if (order === null) return;
    if (!leaves && targetStatus === ticket.status && order === ticket.order) return;
    dropped.current = ticket.id;
    onMove(ticket.id, targetStatus, order);
  };

  const dragging = tickets.find((t) => t.id === dragId);
  const tracked = byColumn.get("tracking") ?? [];
  const trackRow = useTrackingOpen(filtered ? filter?.key ?? "" : null);

  // Phones: Planning, Backlog and Done are small count tiles; one of them can be open under the row.
  const remembered = phone && phoneSpot.slug === slug;
  const [phoneOpen, setPhoneOpen] = useState<Status | null>(remembered ? phoneSpot.open : null);
  useEffect(() => {
    if (phone) Object.assign(phoneSpot, { slug, open: phoneOpen });
  }, [phone, slug, phoneOpen]);

  // A search whose matches are all in folded tiles opens the first of them until the search is cleared (desktop: a
  // folded tile; phone: a small tile). A settled search gets one chance; the user's own folding or picking wins.
  // A card searched by its full id opens its own tile, even when other matches are in view.
  const key = filter?.key;
  const lead = filter?.lead;
  const leadTile = useMemo(() => {
    const t = lead ? tickets.find((x) => x.id === lead) : undefined;
    return t && boardColumnOf(t);
  }, [lead, tickets]);
  // What was handled last: a search (with its lead, which Done's search may bring later), or the user's own pick.
  const goal = key && lead ? `${key} ${lead}` : key;
  const handled = useRef<string>();
  const phoneOrigin = useRef<Status | null | undefined>(undefined);
  const lastCollapsed = useRef(collapsed);
  const [settled, setSettled] = useState<string>();
  useLayoutEffect(() => {
    handled.current = undefined;
    setSettled(undefined);
    if (!key) return;
    const timer = setTimeout(() => setSettled(key), 250);
    return () => clearTimeout(timer);
  }, [key, phone]);
  useLayoutEffect(() => () => {
    phoneOrigin.current = undefined;
    setTemporary(null);
  }, [phone, slug, setTemporary]);
  const pickMini = (id: Status) => {
    handled.current = BY_USER;
    phoneOrigin.current = undefined;
    const next = phoneOpen === id ? null : id;
    opening.current = next;
    setPhoneOpen(next);
  };
  // A tapped tile's list opens under the row, which often sits at the bottom of the screen: bring the row to the top, so
  // the list starts in view and a second tap closes it. Done has nothing to show until its first cards load (they load
  // once its end is on screen), so it is brought up again when they land, unless the user scrolled meanwhile.
  const opening = useRef<Status | null>(null);
  const waitsForCards = !byColumn.get("done")?.length && (done?.more ?? 0) > 0;
  useEffect(() => {
    if (!phoneOpen || opening.current !== phoneOpen) return;
    if (phoneOpen !== "done" || !waitsForCards) opening.current = null;
    document.querySelector(".board .bento-minis")?.scrollIntoView?.({ block: "start", behavior: reducedMotion() ? "auto" : "smooth" });
  }, [phoneOpen, waitsForCards]);
  const userScrolled = () => { opening.current = null; };
  useLayoutEffect(() => {
    // Both the tile controls and the command bar update the saved set.
    if (lastCollapsed.current !== collapsed) {
      lastCollapsed.current = collapsed;
      handled.current = BY_USER;
    }
    if (!key) {
      if (temporary) setTemporary(null);
      if (phoneOrigin.current !== undefined) {
        setPhoneOpen(phoneOrigin.current);
        phoneOrigin.current = undefined;
      }
      return;
    }
    if (loading || key !== settled || handled.current === goal || handled.current === BY_USER) return;
    const hits = BOARD_COLUMNS.map(({ id }) => !!byColumn.get(id)?.length || (id === "in_progress" && !!byColumn.get("ready")?.length));
    const first = leadTile && leadTile !== "tracking" ? BOARD_COLUMNS.findIndex((c) => c.id === leadTile) : hits.indexOf(true);
    if (first < 0) return;
    const shownTile = (id: Status) => (phone ? !PHONE_MINIS.includes(id) || phoneOpen === id : !collapsed.has(id) || temporary === id);
    const visible = leadTile ? leadTile === "tracking" || shownTile(BOARD_COLUMNS[first].id) : !!byColumn.get("tracking")?.length || BOARD_COLUMNS.some(({ id }, i) => hits[i] && shownTile(id));
    if (!visible) {
      const id = BOARD_COLUMNS[first].id;
      if (phone) {
        if (phoneOrigin.current === undefined) phoneOrigin.current = phoneOpen;
        setPhoneOpen(id);
      } else {
        setTemporary(id);
        return;
      }
    }
    handled.current = goal;
  }, [key, goal, leadTile, settled, loading, byColumn, phone, phoneOpen, collapsed, temporary, setTemporary]);

  // Once a search settles, its first match comes into view (a tile under a notice, or below the fold, could hide the
  // only one). The scroll moves no focus, so typing carries on; each search reveals once.
  const revealed = useRef<string>();
  useEffect(() => {
    // Done's search still running can reshape the tiles: wait for it.
    if (!key || loading || filter?.incomplete || key !== settled || revealed.current === key) return;
    const card = lead ? [...document.querySelectorAll<HTMLElement>(".board.bento .sortable-card")].find((c) => c.dataset.ticket === lead)
      : document.querySelector<HTMLElement>(".board.bento .column:not(.collapsed) .column-body .card:not(.skeleton-card)");
    if (!card) return;
    revealed.current = key;
    card.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  });
  // While a search matches cards somewhere, tiles without one fold to their header; all of them once it is sure that
  // nothing matches (App's row over the board says that, once).
  const folds = filtered && !loading && (!filter?.incomplete || [...byColumn.values()].some((l) => l.length > 0));

  // Need me and In Progress as this device last saw them on this board, for the next time it loads. A search shows only part.
  const nowQuiet = (["review", "in_progress"] as const).filter((id) => !byColumn.get(id)?.length && !(id === "in_progress" && byColumn.get("ready")?.length)).join();
  useEffect(() => {
    if (slug && !loading && !filtered) keepQuietTiles(slug, nowQuiet ? nowQuiet.split(",") as QuietTile[] : []);
  }, [slug, loading, filtered, nowQuiet]);
  const wasQuiet = useMemo(() => (loading && !filtered ? quietTiles(slug) : []), [slug, loading, filtered]);

  const columnOf = (id: Status) => {
    const c = BOARD_COLUMNS.find((x) => x.id === id)!;
    const here = (byColumn.get(id)?.length ?? 0) + (id === "in_progress" ? byColumn.get("ready")?.length ?? 0 : 0) + (id === "done" ? done?.more ?? 0 : 0);
    return (
      <Column key={c.id} {...c} slug={slug} tickets={leadFirst(byColumn.get(c.id) ?? [], lead)} lead={c.id === "in_progress" ? lead : undefined} queue={c.id === "in_progress" ? byColumn.get("ready") : undefined} held={restartPending} onOpen={onOpen} onAdd={onAdd} filtered={filtered} incomplete={filter?.incomplete} loading={loading} lit={lit === `col:${c.id}`} quiet={wasQuiet.some((q) => q === id)} ctx={ctx} phone={phone}
        done={c.id === "done" ? done : undefined} dragId={dragId} takesBack={c.id === "review" && dragging && comesBack(dragging) ? (dragging.tracking?.on ? "Tracking only goes off" : "The snooze ends") : undefined} top={c.id === "backlog" ? backlogTop : undefined}
        waitsElsewhere={c.id === "review" && [...byColumn].some(([place, list]) => place !== "review" && list.some((t) => t.attention))}
        worksElsewhere={c.id === "in_progress" && !!byColumn.get("review")?.some((t) => t.running || !!t.familyWorking)}
        traces={c.id === "review" ? traces : undefined} noMatch={folds && here === 0 && !(id === "done" && filter?.incomplete) && !(id === "review" && traces.length > 0)}
        match={phone && filter && totals ? { hasWords: filter.hasWords, total: totals(c.id), clear: filter.clear } : undefined}
        collapsed={!phone && collapsed.has(c.id) && !(filter && temporary === c.id)} onCollapse={(v) => setColumnCollapsed(c.id, v)} />
    );
  };
  const mini = (id: Status) => {
    const c = BOARD_COLUMNS.find((x) => x.id === id)!;
    const list = byColumn.get(id) ?? [];
    const n = list.length + (id === "done" ? done?.more ?? 0 : 0);
    return (
      <MiniTile key={id} id={id} label={c.label} count={n} unknown={loading || (!!filter?.incomplete && id === "done" && !n)}
        needYou={list.filter((t) => t.attention).length} suggested={id === "backlog" ? suggested : 0} open={phoneOpen === id} onPick={() => pickMini(id)} dragging={!!dragId} lit={lit === `mini:${id}`} />
    );
  };

  const tracking = !loading && tracked.length > 0 && (
    <TrackingRow tickets={tracked} open={trackRow.open} onToggle={trackRow.toggle} drop={dragging ? trackDrop(dragging) : null} lit={lit === "col:tracking"}>
      {leadFirst(tracked, lead).map((t) => <SortableCard key={t.id} ticket={t} onOpen={onOpen} ctx={ctx} />)}
    </TrackingRow>
  );

  return (
    <DndContext accessibility={ACCESSIBILITY} sensors={sensors} collisionDetection={collision} autoScroll={autoScroll}
      onDragStart={onDragStart} onDragOver={onDragOver} onDragEnd={onDragEnd} onDragCancel={endDrag}>
      <main ref={boardRef} className={`board bento${fadeIn ? " fade-in" : ""}${dragId ? " dragging" : ""}`} onTouchMove={userScrolled} onWheel={userScrolled}>
        {phone ? <>
          {columnOf("review")}
          {columnOf("in_progress")}
          {tracking}
          <div className="bento-minis" role="group" aria-label="More tiles">{PHONE_MINIS.map(mini)}</div>
          {phoneOpen && columnOf(phoneOpen)}
        </> : <>
          {/* What waits for the user in the middle, over the work itself; Backlog to Planning is a short drag up. */}
          <div className="bento-stack">{columnOf("planning")}{columnOf("backlog")}</div>
          <div className="bento-stack">{columnOf("review")}{columnOf("in_progress")}{tracking}</div>
          <div className="bento-stack">{columnOf("done")}</div>
        </>}
      </main>
      <DragOverlay className={GHOST}>{dragging ? <Card ticket={dragging} dragging usual={usual} /> : null}</DragOverlay>
    </DndContext>
  );
}
