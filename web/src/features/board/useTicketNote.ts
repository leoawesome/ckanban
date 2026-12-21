import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { useImagePaste } from "../../lib/imagePaste";
import { insertBlock } from "../../lib/imageText";
import { ticketBody } from "./newTicketText";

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

function removePhoto(note: Note, photo: Photo) {
  let start = photo.at, end = start + photo.label.length;
  if (note.text[start - 1] === "\n") start--;
  else if (note.text[end] === "\n") end++;
  return replaceRange(note, start, end, "");
}

export function useTicketNote(initial: string, ref: RefObject<HTMLTextAreaElement>) {
  const [draft, setDraft] = useState<Note>({ text: initial, photos: [] });
  const [files, setFiles] = useState("");
  const next = useRef(0);
  const uploads = useImagePaste(setFiles, {
    insert(tokens, start, end) {
      const labels = tokens.map(() => `[Image ${++next.current}]`);
      setDraft(prev => {
        let from = start, to = end;
        for (const p of prev.photos) {
          const last = p.at + p.label.length;
          if (from === to && from > p.at && from < last) from = to = last;
          else if (from < last && to > p.at) {
            from = Math.min(from, p.at);
            to = Math.max(to, last);
          }
        }
        const block = insertBlock(prev.text, from, to, labels);
        const changed = replaceRange(prev, from, to, block.value.slice(from, block.start));
        let at = from + Number(block.value[from] === "\n");
        const added = tokens.map((token, i) => {
          const label = labels[i];
          const photo = { token, label, at };
          at += label.length + 1;
          return photo;
        });
        return { text: changed.text, photos: [...changed.photos, ...added].sort((a, b) => a.at - b.at),
          caret: block.start };
      });
    },
    finish(token, markdown) {
      setDraft(prev => {
        const photo = prev.photos.find(p => p.token === token);
        if (!photo) return prev;
        if (!markdown) return removePhoto(prev, photo);
        return { ...prev, photos: prev.photos.map(p => p === photo ? { ...p, token: markdown } : p) };
      });
    },
  });
  useLayoutEffect(() => {
    if (draft.caret !== undefined) ref.current?.setSelectionRange(draft.caret, draft.caret);
  }, [draft.text]);
  // A deleted pending label should stop its upload just like the tile's cancel button.
  const previous = useRef(draft.photos);
  useLayoutEffect(() => {
    const present = new Set(draft.photos.map(p => p.label));
    for (const p of previous.current) {
      if (p.token.startsWith("![uploading") && !present.has(p.label)) uploads.remove(p.token);
    }
    previous.current = draft.photos;
  }, [draft.photos]);
  const setNote = (text: string) => setDraft(prev => editNote(prev, text));
  const remove = (token: string) => {
    if (!token.startsWith("!")) return uploads.remove(token);
    setDraft(prev => {
      const photo = prev.photos.find(p => p.token === token);
      return photo ? removePhoto(prev, photo) : prev;
    });
  };
  const attachments = ticketBody(draft.photos.map(p => p.token).join("\n"), files);
  let offset = 0, body = "";
  for (const p of draft.photos) {
    body += draft.text.slice(offset, p.at) + p.token;
    offset = p.at + p.label.length;
  }
  return { note: draft.text, setNote, images: { ...uploads, remove }, attachments,
    body: ticketBody(body + draft.text.slice(offset), files) };
}
