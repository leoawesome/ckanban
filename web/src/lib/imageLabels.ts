import { useLayoutEffect, useRef, type RefObject } from "react";
import { filesAt, photosAt, uploadTokens } from "./attachText";

/** A photo or another file (`name`) in the box: the label it shows, and the Markdown it stands for. */
type Photo = { at: number; label: string; token: string; name?: string };
type Note = { text: string; photos: Photo[]; caret?: number };

// Track only labels inserted by the picker. Typing or pasting identical text can't attach a photo.
// Expand a partial deletion (including phone backspace) to the whole label.
export function editNote(before: Note, text: string): Note {
  const old = before.text;
  if (!before.photos.length || old === text) return { text, photos: before.photos };
  let left = 0, right = 0;
  const limit = Math.min(old.length, text.length);
  while (left < limit && old[left] === text[left]) left++;
  while (right < limit - left && old.at(-right - 1) === text.at(-right - 1)) right++;
  // Adjacent labels share a prefix. Deleting the first line can make the
  // common prefix appear to end inside it. Compare whole labels instead.
  const delta = text.length - old.length;
  let start = left, end = old.length - right;
  for (const p of before.photos) {
    const last = p.at + p.label.length;
    if (p.at < left && left < last) start = p.at;
    if (p.at < old.length - right && old.length - right < last) end = last;
  }
  const inserted = text.slice(start, end + delta);
  const labels = new Map(before.photos.filter(p => p.at >= start && p.at < end).map(p => [p.label, p]));
  const kept: Photo[] = [];
  const any = [...labels.keys()].map(l => l.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  for (const m of any ? inserted.matchAll(new RegExp(any, "g")) : []) {
    const p = labels.get(m[0]);
    if (p) {
      kept.push({ ...p, at: start + m.index });
      labels.delete(m[0]);
    }
  }
  // Drop any remaining fragment of a damaged label, preserving newly typed text.
  const trimLeft = kept[0]?.at === start ? 0 : left - start;
  const tail = kept.at(-1);
  const trimRight = tail && tail.at + tail.label.length === end + delta ? 0 : end - (old.length - right);
  const result = replaceRange(before, start, end, inserted.slice(trimLeft, inserted.length - trimRight));
  result.photos.push(...kept.map(p => ({ ...p, at: p.at - trimLeft })));
  result.photos.sort((a, b) => a.at - b.at);
  if (!trimLeft && !trimRight) result.caret = undefined;
  return result;
}

function replaceRange(prev: Note, start: number, end: number, inserted: string): Note {
  const delta = inserted.length - (end - start);
  const photos = prev.photos.filter(p => p.at >= end || p.at + p.label.length <= start)
    .map(p => p.at >= end ? { ...p, at: p.at + delta } : p);
  return { text: prev.text.slice(0, start) + inserted + prev.text.slice(end), photos, caret: start + inserted.length };
}

// Keep Markdown in saved drafts and messages. Only the textarea sees labels: "[Image 1]", "[prices.pdf]", and
// "[prices.pdf 2]" for a second file of that name. No two are the same, as editNote finds them by their words.
export function imageNote(markdown: string): Note {
  let offset = 0, text = "";
  const images = photosAt(markdown).map(({ at, p }, i) => ({ at, token: p.token, label: `[Image ${i + 1}]` }));
  const taken = new Set(images.map(p => p.label));
  const files = filesAt(markdown).map(({ at, f }) => {
    const label = (n: number) => `[${f.name}${n > 1 ? ` ${n}` : ""}]`;
    let n = 1;
    while (taken.has(label(n))) n++;
    taken.add(label(n));
    return { at, token: f.token, name: f.name, label: f.state === "uploading" ? `[Uploading ${label(n).slice(1, -1)}…]` : label(n) };
  });
  const photos = [...images, ...files].sort((a, b) => a.at - b.at).map((p): Photo => {
    text += markdown.slice(offset, p.at);
    offset = p.at + p.token.length;
    const photo = { ...p, at: text.length };
    text += p.label;
    return photo;
  });
  return { text: text + markdown.slice(offset), photos };
}

export function markdownOf(note: Note) {
  let offset = 0, text = "";
  for (const p of note.photos) {
    text += note.text.slice(offset, p.at) + p.token;
    offset = p.at + p.label.length;
  }
  return text + note.text.slice(offset);
}

// Uploads edit Markdown. Translate the selection across every image before the caret.
export function imageIndex(note: Note, index: number, toMarkdown: boolean, rangeStart = false) {
  let delta = 0;
  for (const p of note.photos) {
    const at = toMarkdown ? p.at : p.at - delta;
    const from = toMarkdown ? p.label : p.token;
    const to = toMarkdown ? p.token : p.label;
    if (index <= at) break;
    if (index < at + from.length) return at + delta + (rangeStart ? 0 : to.length);
    delta += to.length - from.length;
  }
  return index + delta;
}

/** `onDrop` (chats): the finished photos and files that typing or deleting just took out of the text. */
export function useImageField(markdown: string, ref: RefObject<HTMLTextAreaElement>, uploads?: { remove: (token: string) => void }, chat = false, onDrop?: (gone: Photo[]) => void) {
  const note = uploads ? imageNote(markdown) : { text: markdown, photos: [] };
  const caret = useRef<number>();
  useLayoutEffect(() => {
    if (caret.current !== undefined) ref.current?.setSelectionRange(caret.current, caret.current);
    caret.current = undefined;
  });
  function read(text: string) {
    if (!note.photos.length) return text;
    const changed = editNote(note, text);
    const left = new Set(changed.photos.map(p => p.label));
    const gone = note.photos.filter(p => !left.has(p.label));
    const pending = new Set(uploadTokens(markdown));
    if (!chat) for (const p of gone) if (pending.has(p.token)) uploads?.remove(p.token);
    const finished = gone.filter(p => !pending.has(p.token));
    if (finished.length) onDrop?.(finished);
    // Removing an image can renumber the remaining labels and reset a controlled textarea.
    const next = markdownOf(changed);
    const at = changed.caret ?? ref.current?.selectionStart;
    caret.current = at === undefined ? at : imageIndex(imageNote(next), imageIndex(changed, at, true), false);
    return next;
  }
  return { text: note.text, read };
}
