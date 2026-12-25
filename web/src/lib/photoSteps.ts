/** How the photo viewer (components/PhotoViewer.tsx) steps between photos and zooms (pure, unit tested in features/ticket/formPhotos.test.ts). */

/** The photo after moving `by` from `at` in the viewer: it wraps round at both ends, as in the mockup. */
export function stepPhoto(at: number, by: number, count: number): number {
  if (count <= 0) return 0;
  return (((at + by) % count) + count) % count;
}

/** The viewer's title, e.g. "Photo 2 of 5" ("Photo" alone for one). */
export const photoTitle = (at: number, count: number) => (count > 1 ? `Photo ${at + 1} of ${count}` : "Photo");

export const MAX_ZOOM = 400;

/** The zoom a tap goes to: the picture's real size, at least 200% and at most 400%, in the slider's steps of 10. */
export const realZoom = (natural: number, whole: number) =>
  Math.min(MAX_ZOOM, Math.max(200, Math.round((natural / whole) * 10) * 10 || 200));

/** The zoom of a pinch that began at `from` and made the fingers `scale` times as far apart. */
export const pinchZoom = (from: number, scale: number) => Math.min(MAX_ZOOM, Math.max(100, from * scale));

/** The zoom after one wheel step of a trackpad pinch. A mouse wheel's big steps count as a smaller one. */
export const wheelZoom = (from: number, deltaY: number) => pinchZoom(from, Math.exp(-Math.min(50, Math.max(-50, deltaY)) * 0.01));

/** Has a finger or the mouse stayed close enough to where it went down for a tap (not a drag)? */
export const isTap = (dx: number, dy: number, max = 8) => Math.hypot(dx, dy) <= max;

/** A horizontal swipe on the photo: -1 (to the previous), 1 (to the next) or 0 (too short, or more up and down). */
export function swipeStep(dx: number, dy: number, min = 40): -1 | 0 | 1 {
  if (Math.abs(dx) < min || Math.abs(dx) < Math.abs(dy) * 1.5) return 0;
  return dx < 0 ? 1 : -1;
}
