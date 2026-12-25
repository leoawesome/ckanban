import type { Status } from "../../lib/api";

/** The tiles that fold to one calm row while empty. */
export type QuietTile = Extract<Status, "review" | "in_progress">;

const KEY = "ckanban.quietTiles";
const TILES: readonly QuietTile[] = ["review", "in_progress"];

// One small entry a board, read and written whole: a person has a handful of boards.
function readAll(): Record<string, unknown> {
  try {
    const all: unknown = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    return all && typeof all === "object" && !Array.isArray(all) ? all as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

/** The tiles of this board that were empty when last seen on this device: they keep their low row while it loads. */
export function quietTiles(slug: string | undefined): readonly QuietTile[] {
  const kept = slug ? readAll()[slug] : undefined;
  return Array.isArray(kept) ? TILES.filter((id) => kept.includes(id)) : [];
}

export function keepQuietTiles(slug: string, quiet: readonly QuietTile[]) {
  if (quietTiles(slug).join() === quiet.join()) return;
  try {
    localStorage.setItem(KEY, JSON.stringify({ ...readAll(), [slug]: quiet }));
  } catch {}
}
