// How wide the Chat page's side columns are: what the user chose, kept in this browser, and what fits the window now.
export type Side = "mates" | "tickets";
export type Widths = Record<Side, number>;

export const LIMITS: Record<Side, { min: number; max: number; first: number }> = {
  mates: { min: 240, max: 480, first: 300 },
  /* With 10px around the panel in it. */
  tickets: { min: 320, max: 720, first: 400 },
};
/** The chat keeps this much. */
export const CHAT_MIN = 600;

const clamp = (n: number, min: number, max: number) => Math.round(Math.max(min, Math.min(n, max)));

/** The widest one side can be in a window that shows only this one: the chat keeps CHAT_MIN, or in a window too narrow for
 *  that what a share of the window leaves it. */
function alone(side: Side, room: number): number {
  const share = side === "mates" ? clamp(room * 0.36, 280, 360) : clamp(room * 0.42, 320, 448);
  return Math.max(LIMITS[side].min, Math.min(LIMITS[side].max, room - Math.min(CHAT_MIN, room - share)));
}

/** The widest `side` can be, next to the other one as wide as `other` (null: it isn't there). */
export function widest(side: Side, room: number, other: number | null): number {
  if (other === null) return alone(side, room);
  return Math.max(LIMITS[side].min, Math.min(LIMITS[side].max, room - other - CHAT_MIN));
}

/** The widths that show in a page this wide. `only`: the one side of a narrow page. What the user chose isn't changed: the
 *  tickets give way first, then the teammates. */
export function shownWidths(saved: Partial<Widths>, room: number, only: Side | null): Widths {
  const want = (s: Side) => clamp(saved[s] ?? LIMITS[s].first, LIMITS[s].min, LIMITS[s].max);
  const w = { mates: want("mates"), tickets: want("tickets") };
  if (only) return { ...w, [only]: Math.min(w[only], alone(only, room)) };
  w.tickets = Math.min(w.tickets, widest("tickets", room, w.mates));
  w.mates = Math.min(w.mates, widest("mates", room, w.tickets));
  return w;
}

const KEY = "ckanban.chatpage.widths";
export function savedWidths(): Partial<Widths> {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "{}") as Partial<Widths> | null;
    return Object.fromEntries(Object.entries(v ?? {}).filter(([k, n]) => k in LIMITS && Number.isFinite(n)));
  } catch { return {}; }
}
export function saveWidths(w: Partial<Widths>) {
  try { localStorage.setItem(KEY, JSON.stringify(w)); } catch { /* Kept until the page closes. */ }
}
