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

// Prefer whatever is under the pointer (a card beats its tile); fall back to nearest card.
export const collision: CollisionDetection = (all) => {
  const args = inSight(all);
  // Keyboard drags have no pointer: take what the moved card overlaps most (a card, else the tile).
  if (!args.pointerCoordinates) {
    const overlap = rectIntersection(args);
    if (overlap.length) return [overlap[0]];
    return closestCenter(args);
  }
  const hits = pointerWithin(args);
  if (hits.length) {
    const card = hits.find((h) => !isTile(h.id));
    return [card ?? hits[0]];
  }
  return closestCenter(args);
};
