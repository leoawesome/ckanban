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

// The viewer's stepping rules live with the shared viewer; re-exported so this feature reads them from one place.
export { photoTitle, stepPhoto, swipeStep } from "../../lib/photoSteps";
