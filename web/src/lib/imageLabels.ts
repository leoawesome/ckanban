import { useLayoutEffect, useRef, type RefObject } from "react";
import { photosAt } from "./attachText";

type Photo = { at: number; label: string; token: string };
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
  for (const m of inserted.matchAll(/\[Image \d+\]/g)) {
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

// Keep Markdown in saved drafts and messages. Only the textarea sees labels.
export function imageNote(markdown: string): Note {
  let offset = 0, text = "";
  const photos = photosAt(markdown).map(({ at, p }, i) => {
    text += markdown.slice(offset, at);
    const label = `[Image ${i + 1}]`;
    const photo = { label, token: p.token, at: text.length };
    text += label;
    offset = at + p.token.length;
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

export function useImageField(markdown: string, ref: RefObject<HTMLTextAreaElement>, uploads?: { remove: (token: string) => void }, chat = false) {
  const note = uploads ? imageNote(markdown) : { text: markdown, photos: [] };
  const caret = useRef<number>();
  useLayoutEffect(() => {
    if (caret.current !== undefined) ref.current?.setSelectionRange(caret.current, caret.current);
    caret.current = undefined;
  });
  function read(text: string) {
    if (!note.photos.length) return text;
    const changed = editNote(note, text);
    if (!chat && changed.photos.length < note.photos.length) {
      const remaining = new Set(changed.photos.map(p => p.token));
      for (const p of note.photos) {
        if (p.token.startsWith("![uploading") && !remaining.has(p.token)) uploads?.remove(p.token);
      }
    }
    // Removing an image can renumber the remaining labels and reset a controlled textarea.
    caret.current = changed.caret ?? ref.current?.selectionStart;
    return markdownOf(changed);
  }
  return { text: note.text, read };
}
