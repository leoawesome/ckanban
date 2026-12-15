/** How the photo viewer (components/PhotoViewer.tsx) steps between photos (pure, unit tested in features/ticket/formPhotos.test.ts). */

/** The photo after moving `by` from `at` in the viewer: it wraps round at both ends, as in the mockup. */
export function stepPhoto(at: number, by: number, count: number): number {
  if (count <= 0) return 0;
  return (((at + by) % count) + count) % count;
}

/** The viewer's title, e.g. "Photo 2 of 5" ("Photo" alone for one). */
export const photoTitle = (at: number, count: number) => (count > 1 ? `Photo ${at + 1} of ${count}` : "Photo");

/** A horizontal swipe on the photo: -1 (to the previous), 1 (to the next) or 0 (too short, or more up and down). */
export function swipeStep(dx: number, dy: number, min = 40): -1 | 0 | 1 {
  if (Math.abs(dx) < min || Math.abs(dx) < Math.abs(dy) * 1.5) return 0;
  return dx < 0 ? 1 : -1;
}
