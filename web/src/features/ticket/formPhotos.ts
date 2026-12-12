/** The photos a question in the question form shows (pure, unit tested in formPhotos.test.ts). */

/** At most this many thumbnails show under a question; the last one carries "+N" when there are more. */
export const MAX_THUMBS = 4;

const PHOTO_LINK = /^\/api\/attachments\/[0-9a-f]{32}\.(?:png|jpe?g|gif|webp)$/;

/**
 * The question's photos the form may load: only board image links (`/api/attachments/<32 hex>.<png|jpg|jpeg|gif|webp>`),
 * as the server sends them. Anything else (an outside address, a local path) is left out, so the form never loads it.
 */
export function questionPhotos(images: unknown): string[] {
  if (!Array.isArray(images)) return [];
  return images.filter((s): s is string => typeof s === "string" && PHOTO_LINK.test(s));
}

/** The thumbnails to draw, and the "+N" on the last one (0: no badge). 6 photos: 4 squares, "+3" on the 4th. */
export function thumbnails(photos: string[]): { shown: string[]; more: number } {
  if (photos.length <= MAX_THUMBS) return { shown: photos, more: 0 };
  return { shown: photos.slice(0, MAX_THUMBS), more: photos.length - (MAX_THUMBS - 1) };
}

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
