import { filters, type Filter } from "../features/activity/history";
import { NO_PLACE, type ChatPlace } from "../features/chatpage/place";
import { type CardPos } from "./keynav";

/**
 * URL hash is the source of truth for what's open: #/<profile> or #/<profile>/<ticketId>. Pages that aren't a board
 * start with "~" (#/~messages/<id>, helper.ts) and leave the board and ticket as they are.
 */
export function parseHash(hash = location.hash): { slug: string | null; ticket: string | null } {
  if (hash.startsWith("#/~")) return { slug: null, ticket: null };
  let path = hash.replace(/^#/, "").replace(/\?.*$/, "");
  try {
    path = decodeURIComponent(path);
  } catch {}
  const [, slug, ticket] = path.split("/");
  return { slug: slug || null, ticket: ticket || null };
}

export function hashFor(slug: string | null, ticket?: string | null): string {
  if (!slug) return "#/";
  return `#/${encodeURIComponent(slug)}${ticket ? `/${encodeURIComponent(ticket)}` : ""}`;
}

const CHAT_HASH = "#/~chat";

/** What a Chat page address shows: #/~chat, #/~chat/<teammate> or #/~chat/<teammate>/<board>/<ticket>, and with
 *  ?asks=<board>/<ticket> (an alert's tap) the question the chat opens at. Null: another address. */
export function chatRoute(hash = location.hash): ChatPlace | null {
  const path = hash.replace(/\?.*$/, "");
  if (path !== CHAT_HASH && !path.startsWith(`${CHAT_HASH}/`)) return null;
  const [bot, board, id] = path.slice(CHAT_HASH.length + 1).split("/").map((part) => {
    try {
      return decodeURIComponent(part);
    } catch {
      return part;
    }
  });
  if (!bot) return NO_PLACE;
  const at = new URLSearchParams(hash.split("?")[1]).get("asks")?.split("/");
  return { bot, ticket: board && id ? { board, id } : null, ...(at?.[0] && at[1] ? { asks: { board: at[0], id: at[1] } } : {}) };
}

/** `main`: the teammate to name when a ticket stands beside the main one's chat (the address needs a name before it). */
export function chatHash({ bot, ticket }: ChatPlace, main?: string): string {
  const who = bot ?? (ticket ? main : null);
  if (!who) return CHAT_HASH;
  return [CHAT_HASH, who, ...(ticket ? [ticket.board, ticket.id] : [])].map((p, i) => (i ? encodeURIComponent(p) : p)).join("/");
}

/** Where the arrow keys stop: the cards, the Tracking row's own button and Done's "See all". */
const STOP = ".sortable-card, .track-head, .tile-more";

/** The element with the keyboard is one of the arrow keys' stops, or inside one (a card's own button). */
export const onStop = (el: Element | null): boolean => !!el?.closest(STOP);

/**
 * The arrow keys' stops on screen, per expanded column, in board order. Tracking and its cards end the In progress
 * column they sit under, so Down reaches them and Right from In progress still goes to Done.
 */
export function cardGrid(): HTMLElement[][] {
  const grid: HTMLElement[][] = [];
  for (const c of document.querySelectorAll<HTMLElement>(".board .column")) {
    const stops = [...c.querySelectorAll<HTMLElement>(".track-head, .column-body > :is(.sortable-card, .tile-more)")];
    if (c.matches(".col-tracking") && grid.length) grid[grid.length - 1].push(...stops);
    else grid.push(stops);
  }
  return grid;
}

/** Where the first key press lands with nothing selected: the board's first card, before a Tracking row or "See all". */
export function firstCard(grid: HTMLElement[][]): CardPos | null {
  for (let col = 0; col < grid.length; col++) {
    const row = grid[col].findIndex((el) => el.matches(".sortable-card"));
    if (row >= 0) return { col, row };
  }
  return null;
}

export function focusedCard(grid: HTMLElement[][]): CardPos | null {
  const el = document.activeElement?.closest(STOP);
  for (let col = 0; col < grid.length; col++) {
    const row = grid[col].findIndex((c) => c === el);
    if (row >= 0) return { col, row };
  }
  return null;
}

/** The board card that has the keyboard, if any (its ticket id). */
export function focusedCardId(): string | null {
  return (document.activeElement as HTMLElement | null)?.closest?.(".sortable-card")?.getAttribute("data-ticket") ?? null;
}

/** Give a card the keyboard again by ticket id (after it moved to another column, its element is a new one). */
export function refocusCard(id: string) {
  setTimeout(() => {
    const el = [...document.querySelectorAll<HTMLElement>(".sortable-card")].find((c) => c.dataset.ticket === id);
    el?.focus({ preventScroll: true });
    el?.scrollIntoView({ block: "nearest", inline: "nearest" });
  });
}

export function focusCard(pos: CardPos | null, grid = cardGrid()) {
  const col = pos && grid[pos.col];
  const el = col && col[Math.min(pos.row, col.length - 1)];
  if (!el) return;
  el.focus({ preventScroll: true });
  el.scrollIntoView({ block: "nearest", inline: "nearest" });
}

export const activityHash = (kind: Filter) => "#/~activity" + (kind === "all" ? "" : "/" + kind);
export function activityRoute(hash = location.hash): Filter | null {
  const [, page, kind] = hash.split("/");
  if (page !== "~activity") return null;
  return Object.hasOwn(filters, kind) ? kind as Filter : "all";
}
