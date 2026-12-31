/**
 * The floating panel's state (SidePanels.tsx): which one panel shows over the board (Terminal or Files) and its
 * width. Only the width is kept per board in the browser; the panel starts closed on every page load. Pure, so it is
 * tested (panelState.test.ts).
 */

export type PanelId = "terminal" | "files";

/** The panels in their top bar order. */
export const PANELS: { id: PanelId; label: string; keys: string }[] = [
  { id: "terminal", label: "Terminal", keys: "Ctrl+`" },
  { id: "files", label: "Files", keys: "F" },
];
export const panelLabel = (id: PanelId) => PANELS.find((p) => p.id === id)!.label;

export interface PanelsState {
  /** The panel showing; null: none. */
  open: PanelId | null;
  /** The panel's wanted width; null: the default. */
  width: number | null;
}

export const NO_PANELS: PanelsState = { open: null, width: null };

export const panelsKey = (slug: string) => `ckanban.panels.${slug}`;
/** Set once the old bottom panel and side chat keys were removed. */
export const MIGRATED_KEY = "ckanban.panels.migrated";
/** The old bottom panel's and side chat's keys. */
export const OLD_KEYS = [
  "ckanban.dock.open", "ckanban.dock.tab", "ckanban.dock.height",
  ...["terminal", "files", "team", "claude", "huddles"].map((t) => `ckanban.dock.height.${t}`),
  "ckanban.sideChat.open", "ckanban.sideChat.width",
];

/**
 * The saved width; null when missing or unreadable. Older saves (a column of several panels, Changes or Claude among
 * them, folds and height shares) only give their width: everything else is dropped.
 */
export function parsePanels(raw: string | null): PanelsState | null {
  if (!raw) return null;
  let v: any;
  try {
    v = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!v || typeof v !== "object") return null;
  const width = typeof v.width === "number" && Number.isFinite(v.width) && v.width > 0 ? v.width : null;
  return { open: null, width };
}

/** What is saved for a board: the width only (the panel opens closed). */
export const savedPanels = (s: PanelsState) => JSON.stringify({ width: s.width });

type Storage = { get: (k: string) => string | null; set: (k: string, v: string) => void; remove: (k: string) => void };

/** The board's state, always closed; the first read after the upgrade also clears the old bottom panel's keys. */
export function loadPanels(store: Storage, slug: string): PanelsState {
  if (!store.get(MIGRATED_KEY)) {
    store.set(MIGRATED_KEY, "1");
    for (const k of OLD_KEYS) store.remove(k);
  }
  return parsePanels(store.get(panelsKey(slug))) ?? NO_PANELS;
}

/** Shows this panel in place of the one showing. */
export const openPanel = (s: PanelsState, id: PanelId): PanelsState => ({ ...s, open: id });
export const closePanel = (s: PanelsState): PanelsState => ({ ...s, open: null });
/** A top bar icon: shows its panel, or closes it when it is the one showing. */
export const togglePanel = (s: PanelsState, id: PanelId): PanelsState => ({ ...s, open: s.open === id ? null : id });

export const PANEL_DEFAULT = 440;
export const PANEL_MIN = 320;
export const PANEL_MAX = 900;
/** The icon column at the window's left edge (features/rail; `--rail-w` in styles.css). */
export const RAIL_W = 56;
/** The panel leaves at least this much of the window to its left: the icon column, and the board's edge. */
export const PANEL_GAP = RAIL_W + 48;

/**
 * Where the panel floats: `right` is how far its right edge sits from the window's (the open ticket panel's width, so
 * it sits just left of it), `width` the wanted width within PANEL_MIN…PANEL_MAX and the room left of the ticket. When
 * not even PANEL_MIN fits left of the ticket, the panel keeps PANEL_MIN and slides over the ticket's left part.
 */
export function panelPlace(want: number | null, windowWidth: number, ticketWidth: number): { right: number; width: number } {
  const room = windowWidth - ticketWidth - PANEL_GAP;
  const max = Math.max(PANEL_MIN, Math.min(PANEL_MAX, room));
  const w = want !== null && Number.isFinite(want) && want > 0 ? want : PANEL_DEFAULT;
  const width = Math.round(Math.min(max, Math.max(PANEL_MIN, w)));
  const right = Math.max(0, Math.min(ticketWidth, windowWidth - width));
  return { right: Math.round(right), width };
}

/** Least room for an opened file beside the ticket; with less it lies over the ticket. */
export const FILE_MIN = 392;

/** How wide a file stands left of the open ticket: all the room there, up to PANEL_MAX, so it covers an open panel. Null: over the ticket. */
export function filePlace(windowWidth: number, ticketWidth: number): number | null {
  if (windowWidth - ticketWidth - PANEL_GAP < FILE_MIN) return null;
  return panelPlace(PANEL_MAX, windowWidth, ticketWidth).width;
}

/** A page beside an open panel keeps at least this much; on a narrower window the panel covers the rest. */
export const PAGE_MIN = 640 - RAIL_W;

/** How much a page (Schedules, Board settings, Inbox…) gives up on its right so an open panel hides none of its buttons. */
export function pageCover(covered: number, windowWidth: number): number {
  return Math.max(0, Math.min(covered, windowWidth - RAIL_W - PAGE_MIN));
}

/** The "where" hint in a panel's header: the folder its Terminal or Files work in. */
export function whereHint(id: PanelId, _ticket?: { worktree: string | null } | null): string {
  if (id === "terminal" || id === "files") return "board folder";
  return "";
}
