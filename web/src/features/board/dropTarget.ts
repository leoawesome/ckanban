import { closestCenter, pointerWithin, rectIntersection, type ClientRect, type CollisionDetection } from "@dnd-kit/core";

/** A tile's own drop spot: `col:<status>`, or `mini:<status>` for a phone's small tile. */
export const isTile = (id: unknown) => /^(col|mini):/.test(String(id));
type Args = Parameters<CollisionDetection>[0];

/**
 * The drop spots as the user sees them: each card cut to its tile, and cards scrolled out of their tile left out.
 * dnd-kit measures a card where it would be without its list's clipping, so a long list's hidden cards lie over the
 * tiles below it and would take their drops.
 */
function inSight(args: Args): Args {
  const columnOf = (c: Args["droppableContainers"][number]) => (c.data.current as { column?: string } | undefined)?.column;
  const tiles = new Map<string, ClientRect>();
  for (const c of args.droppableContainers) {
    const rect = String(c.id).startsWith("col:") && args.droppableRects.get(c.id);
    const column = columnOf(c);
    if (rect && column) tiles.set(column, rect);
  }
  const droppableRects = new Map(args.droppableRects);
  const droppableContainers = args.droppableContainers.filter((c) => {
    const tile = isTile(c.id) ? undefined : tiles.get(columnOf(c) ?? "");
    const rect = args.droppableRects.get(c.id);
    if (!tile || !rect) return true;
    const top = Math.max(rect.top, tile.top);
    const bottom = Math.min(rect.bottom, tile.bottom);
    if (bottom <= top) return false;
    if (top !== rect.top || bottom !== rect.bottom) droppableRects.set(c.id, { left: rect.left, right: rect.right, width: rect.width, top, bottom, height: bottom - top });
    return true;
  });
  return { ...args, droppableRects, droppableContainers };
}

type Spot = { x: number; y: number };

/** How far beside a tile a drop still counts as that tile: about the gap between two tiles. */
export const REACH_PX = 12;
/** The tile at a spot, or the nearest one within reach; none further out. */
export function tileNear<T extends { rect: Pick<ClientRect, "left" | "top" | "right" | "bottom"> }>(p: Spot, tiles: T[]): T | undefined {
  let best: T | undefined;
  let near = REACH_PX;
  for (const t of tiles) {
    const away = Math.hypot(Math.max(t.rect.left - p.x, 0, p.x - t.rect.right), Math.max(t.rect.top - p.y, 0, p.y - t.rect.bottom));
    if (away <= near && (!best || away < near)) { best = t; near = away; }
  }
  return best;
}

/** The dragged card's copy that follows the pointer (Board's DragOverlay): the board is looked at through it. */
export const GHOST = "drag-ghost";
/** Does the user see the board at this spot? Not under the top bar, a message, the bottom bar or anything else over it. */
export function onBoard(p: Spot): boolean {
  if (typeof document === "undefined" || !document.elementsFromPoint) return true;
  return !!document.elementsFromPoint(p.x, p.y).find((e) => !e.closest(`.${GHOST}`))?.closest(".board");
}

/**
 * Where a drop goes. With a pointer: what is under it (a card beats its tile), else a tile within reach, else nothing,
 * so a card let go outside every tile goes back. `seen`: does the user see the board at that spot?
 */
export const collisionSeen = (seen: (p: Spot) => boolean): CollisionDetection => (all) => {
  const p = all.pointerCoordinates;
  if (p && !seen(p)) return [];
  const args = inSight(all);
  // Keyboard drags have no pointer: take what the moved card overlaps most (a card, else the tile), else the nearest.
  if (!p) {
    const overlap = rectIntersection(args);
    if (overlap.length) return [overlap[0]];
    return closestCenter(args);
  }
  const hits = pointerWithin(args);
  if (hits.length) {
    const card = hits.find((h) => !isTile(h.id));
    return [card ?? hits[0]];
  }
  const tiles = args.droppableContainers.flatMap((c) => {
    const rect = isTile(c.id) && args.droppableRects.get(c.id);
    return rect ? [{ id: c.id, rect }] : [];
  });
  const tile = tileNear(p, tiles);
  return tile ? [{ id: tile.id }] : [];
};
export const collision = collisionSeen(onBoard);
