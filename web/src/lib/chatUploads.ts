import { browserStore, loadSaved, save } from "./drafts";
import { swapHolder } from "./imageText";

// Only live requests and mounted composers. The draft key comes from the composer.
export type UploadDraft = { key: string; text: string; resumable?: string[]; failed?: ReadonlySet<string>; target?: { current: HTMLTextAreaElement | null } };
type Finish = (token: string, replacement: string, error?: string) => void;
export const composers = new Map<string, Finish>();
export const pendingUploads = new Map<string, Map<string, AbortController>>();

/** Photos (their stored address) that arrived incomplete, until the page reloads; their tile says so (AttachmentChips.tsx). */
export const incompletePhotos = new Set<string>();

/** Files that didn't get up, by draft, until the user has seen it: "Not added: a.jpg: too large", or another failure's own words. */
export const droppedFiles = new Map<string, string[]>();
export const NOT_ADDED = "Not added: ";

/** All of them in one line, each named. */
export function failureText(failures: string[]) {
  const files = failures.filter((f) => f.startsWith(NOT_ADDED)).map((f) => f.slice(NOT_ADDED.length));
  return [...failures.filter((f) => !f.startsWith(NOT_ADDED)), ...(files.length ? [NOT_ADDED + files.join("; ")] : [])].join(" ");
}

export function startUpload(key: string, token: string, abort: AbortController) {
  const requests = pendingUploads.get(key) ?? new Map<string, AbortController>();
  requests.set(token, abort);
  pendingUploads.set(key, requests);
}

export function cancelUpload(key: string, token: string) {
  const requests = pendingUploads.get(key);
  requests?.get(token)?.abort();
  requests?.delete(token);
  if (!requests?.size) pendingUploads.delete(key);
}

// A textarea edit replaces one contiguous range. Discard the surviving pieces
// of each damaged marker on either side, retaining the user's replacement.
export function cleanEditedUpload(before: string, after: string, damaged: string[]) {
  let left = 0, right = 0;
  const length = Math.min(before.length, after.length);
  while (left < length && before[left] === after[left]) left++;
  while (right < length - left && before.at(-right - 1) === after.at(-right - 1)) right++;
  let start = left, end = before.length - right;
  for (const token of damaged) {
    const at = before.indexOf(token);
    if (at < 0) continue;
    start = Math.min(start, at);
    end = Math.max(end, at + token.length);
  }
  const inserted = after.slice(left, after.length - right);
  if (!inserted && before[start - 1] === "\n" && (end === before.length || before[end] === "\n")) start--;
  return before.slice(0, start) + inserted + before.slice(end);
}

export function finishUpload(key: string, token: string, replacement: string, error?: string) {
  const requests = pendingUploads.get(key);
  if (!requests?.delete(token)) return;
  if (!requests.size) pendingUploads.delete(key);
  if (error) droppedFiles.set(key, [...(droppedFiles.get(key) ?? []), error]);
  const finish = composers.get(key);
  if (finish) return finish(token, replacement, error);

  // An unattended failure leaves the marker for recovery on reopen. Never recreate
  // a cleared draft or overwrite text edited while the upload was running.
  if (error) return;
  const store = browserStore();
  const draft = loadSaved<string | { typed: string } | { suggestion: string }>(store, key);
  if (!draft || (typeof draft !== "string" && typeof draft !== "object")) return;
  const text = typeof draft === "string" ? draft : "typed" in draft ? draft.typed : draft.suggestion;
  if (typeof text !== "string" || !text.includes(token)) return;
  const next = swapHolder(text, token, replacement, 0, 0).value;
  save(store, key, typeof draft === "string" ? next : "typed" in draft ? { ...draft, typed: next } : { ...draft, suggestion: next });
}
