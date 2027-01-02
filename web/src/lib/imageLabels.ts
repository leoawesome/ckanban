import { useLayoutEffect, useRef, type RefObject } from "react";
import { filesAt, photosAt, uploadTokens } from "./attachText";

/** A photo or another file (`name`) in the box: the label it shows, and the Markdown it stands for. */
type Photo = { at: number; label: string; token: string; name?: string };
type Note = { text: string; photos: Photo[]; caret?: number };
/** A photo or file this box dropped, under the label it had then, with what the box showed `before` it went. */
type Dropped = Photo & { before: Note };
/** What may come back with this change: `dropped`, latest first, and what is selected after the change. */
type Back = { dropped: Dropped[]; from: number; to: number };

// Track only labels inserted by the picker, and those in `back`. Typing or pasting identical text can't attach a photo.
// Expand a partial deletion (including phone backspace) to the whole label.
export function editNote(before: Note, text: string, back?: Back): Note {
  const old = before.text;
  const dropped = back?.dropped ?? [];
  if (!before.photos.length && !dropped.length || old === text) return { text, photos: before.photos };
  let left = 0, right = 0;
  const limit = Math.min(old.length, text.length);
  if (back && dropped.length) {
    // Two equal labels side by side: only the cursor says which one is new.
    while (right < limit && right < text.length - back.to && old.at(-right - 1) === text.at(-right - 1)) right++;
    while (left < limit - right && left < back.from && old[left] === text[left]) left++;
    // The whole old text is back: labels numbered again since then stand for what they did in it. Not by one typed letter.
    const whole = text.length - right - left > 1 && dropped.find(d => d.before.text === text && sameFiles(d.before, before, dropped));
    if (whole) return { text, photos: whole.before.photos };
  } else {
    while (left < limit && old[left] === text[left]) left++;
    while (right < limit - left && old.at(-right - 1) === text.at(-right - 1)) right++;
  }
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
  // Per label the ones it can stand for: what was in the changed part, then what was dropped earlier.
  const labels = new Map<string, Photo[]>();
  for (const p of [...before.photos.filter(p => p.at >= start && p.at < end), ...dropped.map(({ before: _, ...p }) => p)]) {
    labels.set(p.label, [...labels.get(p.label) ?? [], p]);
  }
  const kept: Photo[] = [];
  const any = [...labels.keys()].map(l => l.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  for (const m of any ? inserted.matchAll(new RegExp(any, "g")) : []) {
    const p = labels.get(m[0])?.shift();
    if (p) kept.push({ ...p, at: start + m.index });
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

/** `old` holds exactly what is in the box now plus files that were dropped. */
function sameFiles(old: Note, now: Note, dropped: Dropped[]) {
  const was = new Set(old.photos.map(p => p.token));
  const here = new Set(now.photos.map(p => p.token));
  return now.photos.every(p => was.has(p.token)) && old.photos.every(p => here.has(p.token) || dropped.some(d => d.token === p.token));
}

function replaceRange(prev: Note, start: number, end: number, inserted: string): Note {
  const delta = inserted.length - (end - start);
  const photos = prev.photos.filter(p => p.at >= end || p.at + p.label.length <= start)
    .map(p => p.at >= end ? { ...p, at: p.at + delta } : p);
  return { text: prev.text.slice(0, start) + inserted + prev.text.slice(end), photos, caret: start + inserted.length };
}

// Keep Markdown in saved drafts and messages. Only the textarea sees labels: "[Image 1]", "[prices.pdf]", and
// "[prices.pdf 2]" for a second file of that name. No two are the same, as editNote finds them by their words.
export function imageNote(markdown: string, failed?: ReadonlySet<string>): Note {
  let offset = 0, text = "";
  const images = photosAt(markdown).map(({ at, p }, i) => ({ at, token: p.token, label: `[Image ${i + 1}]` }));
  const taken = new Set(images.map(p => p.label));
  const files = filesAt(markdown).map(({ at, f }) => {
    const label = (n: number) => `[${f.name}${n > 1 ? ` ${n}` : ""}]`;
    let n = 1;
    while (taken.has(label(n))) n++;
    taken.add(label(n));
    return { at, token: f.token, name: f.name, label: f.state === "uploading" && !failed?.has(f.token) ? `[Uploading ${label(n).slice(1, -1)}…]` : label(n) };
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

/**
 * A finished photo or file that typing or cutting took out comes back when one change (paste, Cmd+Z) puts its label
 * back, once each. Cmd+Z does so only while the browser itself brings the words back: often not once the box was
 * rewritten (the labels left were numbered again, a backspace took a whole label).
 * `onDrop` (chats): the finished photos and files that typing or deleting just took out of the text.
 */
export function useImageField(markdown: string, ref: RefObject<HTMLTextAreaElement>, uploads?: { key?: string; failed?: ReadonlySet<string>; remove: (token: string) => void }, chat = false, onDrop?: (gone: Photo[]) => void) {
  const note = uploads ? imageNote(markdown, uploads.failed) : { text: markdown, photos: [] };
  const caret = useRef<number>();
  useLayoutEffect(() => {
    if (caret.current !== undefined) ref.current?.setSelectionRange(caret.current, caret.current);
    caret.current = undefined;
  });
  const dropped = useRef<Dropped[]>([]);
  // What the last change by hand made of the text: any other way to an empty box is Send.
  const own = useRef<string>();
  const key = uploads?.key;
  useLayoutEffect(() => { dropped.current = []; }, [key]);
  useLayoutEffect(() => {
    if (markdown !== own.current) {
      own.current = undefined;
      if (!markdown.trim()) dropped.current = [];
    }
    // Back by the line's Undo.
    dropped.current = dropped.current.filter(d => !markdown.includes(d.token));
  }, [markdown]);
  function read(text: string) {
    if (!note.photos.length && !dropped.current.length) return text;
    const el = ref.current;
    const changed = editNote(note, text, { dropped: dropped.current, from: el?.selectionStart ?? text.length, to: el?.selectionEnd ?? text.length });
    const same = (a: Photo) => (b: Photo) => a.label === b.label && a.token === b.token;
    const gone = note.photos.filter(p => !changed.photos.some(same(p)));
    const back = dropped.current.filter(d => changed.photos.some(p => p.token === d.token));
    dropped.current = dropped.current.filter(d => !back.includes(d));
    const pending = new Set(uploadTokens(markdown));
    if (!chat) for (const p of gone) if (pending.has(p.token)) uploads?.remove(p.token);
    const finished = gone.filter(p => !pending.has(p.token));
    dropped.current.unshift(...finished.map(p => ({ ...p, before: note })));
    if (finished.length) onDrop?.(finished);
    // Removing an image can renumber the remaining labels and reset a controlled textarea.
    const next = markdownOf(changed);
    own.current = next;
    // Cmd+Z leaves what came back selected: the next letter would take it out again.
    const at = changed.caret ?? (back.length ? el?.selectionEnd : el?.selectionStart);
    caret.current = at === undefined ? at : imageIndex(imageNote(next, uploads?.failed), imageIndex(changed, at, true), false);
    return next;
  }
  return { text: note.text, read };
}
