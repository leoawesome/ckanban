import { imageIndex, imageNote } from "./imageLabels";
import { useEffect, useLayoutEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { api } from "./api";
import { cleanFileName, fileHolder, isImageFile, refusal, uploadTokens } from "./attachText";
import { insertBlock, mapIndex, pickRange, swapHolder, type Edit } from "./imageText";
import { cancelUpload, droppedFiles, failureText, incompletePhotos, NOT_ADDED, cleanEditedUpload, startUpload, composers, finishUpload, pendingUploads, type UploadDraft } from "./chatUploads";

let seq = 0;

// New ticket keeps non-image files outside the description.
type SeparateFiles = Dispatch<SetStateAction<string>>;

/** Marks a drag that began inside the zone: the browser hands over a photo dragged from the page as a file too. */
export const OWN_DRAG = "application/x-ckanban-own";

/**
 * Paste, drop or pick (ImagePickButton) images and files into a markdown textarea: each one is uploaded and
 * inserted at the cursor, on its own line, as `![image](/api/attachments/…)` or, for other files,
 * `[<file name>](/api/attachments/…)`. Text paste is left alone. Files that can't be attached are refused with an error.
 */
export function useImagePaste(setValue: Dispatch<SetStateAction<string>>, placement: "inline" | SeparateFiles = "inline", chat?: UploadDraft) {
  const [error, setError] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const uploads = useRef(0);
  const [uploading, setUploading] = useState(false);

  // Where the caret should go once the edited value is rendered (a controlled textarea loses it otherwise).
  // Picked images also move the caret of a box that isn't focused, so the next pick lands after them.
  const caret = useRef<{ el: HTMLTextAreaElement; value: string; start: number; end: number; picked?: boolean } | null>(null);
  useLayoutEffect(() => {
    const c = caret.current;
    caret.current = null;
    if (c && c.el.value === c.value && (c.picked || document.activeElement === c.el)) c.el.setSelectionRange(c.start, c.end);
  });
  // Boxes the user has been in: only their caret says where picked images should go.
  const touched = useRef(new WeakSet<HTMLTextAreaElement>());

  // Apply an edit to the latest state. The textarea's selection refers to what it shows, which can lag
  // behind state by a not-yet-rendered update, so it is mapped onto the state first.
  const edit = (el: HTMLTextAreaElement, f: (v: string, start: number, end: number) => Edit, picked = false) =>
    setValue((v) => {
      const shown = el.value;
      const before = imageNote(v, chat?.failed);
      const start = mapIndex(shown, before.text, el.selectionStart);
      const end = mapIndex(shown, before.text, el.selectionEnd);
      const r = f(v, imageIndex(before, start, true, start !== end), imageIndex(before, end, true));
      const after = imageNote(r.value, chat?.failed);
      caret.current = { el, value: after.text, start: imageIndex(after, r.start, false),
        end: imageIndex(after, r.end, false), picked };
      return r.value;
    });

  // Uploads in flight by placeholder, so a chip's ✕ can cancel one.
  const inFlight = useRef(new Map<string, AbortController>());
  // Without a chat's key nothing outlives this box: its uploads, also those waiting for the line, end with it.
  useEffect(() => () => { for (const abort of inFlight.current.values()) abort.abort(); }, []);
  // Why files of the last batch were left out.
  const failures = useRef<string[]>([]);

  const key = chat?.key;
  const tokens = chat ? uploadTokens(chat.text) : [];
  const previous = useRef(chat);
  const requests = key ? pendingUploads.get(key) : undefined;
  const abandoned = tokens.filter(t => !requests?.has(t) && !chat?.resumable?.includes(t));
  const damaged = requests && chat ? [...requests.keys()].filter(t => !chat.text.includes(t)) : [];
  const [warning, setWarning] = useState<string | null>(null);
  const noticeKey = key + ".upload-interrupted";
  const acknowledge = (message: string | null) => {
    setWarning(message);
    if (!message && key) droppedFiles.delete(key);
    try {
      if (message) sessionStorage.setItem(noticeKey, "1");
      else sessionStorage.removeItem(noticeKey);
    } catch { /* storage unavailable */ }
  };
  // What this page still knows by name, also when it failed while another chat was open; after a reload only that it happened.
  const lost = () => {
    const dropped = key && droppedFiles.get(key);
    return dropped ? `${failureText(dropped).replace(/\.$/, "")}. Attach ${dropped.length > 1 ? "them" : "the file"} again.` : "Upload interrupted. Attach missing files again.";
  };
  useLayoutEffect(() => {
    if (!key) return;
    setError(null);
    setWarning(null);
    try {
      if (sessionStorage.getItem(noticeKey)) setWarning(lost());
    } catch { /* storage unavailable */ }
  }, [key]);
  useLayoutEffect(() => {
    if (!key) return;
    const before = previous.current;
    previous.current = chat;
    if (damaged.length) {
      for (const token of damaged) cancelUpload(key, token);
      acknowledge(lost());
      if (before?.key === key && chat) {
        const cleaned = cleanEditedUpload(before.text, chat.text, damaged);
        setValue(v => v === chat.text ? cleaned : v);
      }
    } else if (abandoned.length) {
      acknowledge(lost());
      setValue(v => abandoned.reduce((text, token) => swapHolder(text, token, "", 0, 0).value, v));
    }
    composers.set(key, (token, replacement, failure) => {
      if (failure) acknowledge(lost());
      const el = chat?.target?.current;
      if (el) edit(el, (v, start, end) => swapHolder(v, token, replacement, start, end));
      else setValue(v => swapHolder(v, token, replacement, 0, 0).value);
    });
    return () => { composers.delete(key); };
  });

  /** Whether an upload that waited still has its place in the text (a chat cancels one whose marker is gone by itself, above). */
  const wanted = (token: string) => key ? Promise.resolve(true) : new Promise<boolean>((yes) => {
    const update = placement !== "inline" && !token.startsWith("!") ? placement : setValue;
    update((v) => { yes(v.includes(token)); return v; });
  });

  const start = (token: string) => {
    const abort = new AbortController();
    if (key) startUpload(key, token, abort);
    else {
      inFlight.current.set(token, abort);
      uploads.current++;
      setUploading(true);
    }
    return abort;
  };
  const finish = (el: HTMLTextAreaElement, token: string, replacement: string, failure?: string) => {
    if (key) return finishUpload(key, token, replacement, failure);
    if (placement !== "inline" && !token.startsWith("!")) placement(v => swapHolder(v, token, replacement, 0, 0).value);
    else edit(el, (v, start, end) => swapHolder(v, token, replacement, start, end));
    if (failure) {
      failures.current.push(failure);
      setError(failureText(failures.current));
    }
    inFlight.current.delete(token);
    if (--uploads.current === 0) setUploading(false);
  };

  const place = (el: HTMLTextAreaElement, holders: string[], picked: boolean) => {
    const inBox = !picked || touched.current.has(el);
    if (placement !== "inline") {
      const files = holders.filter(h => !h.startsWith("!"));
      if (files.length) placement(v => insertBlock(v, v.length, v.length, files).value);
      holders = holders.filter(h => h.startsWith("!"));
    }
    if (holders.length) edit(el, (v, start, end) => insertBlock(v, ...pickRange(v.length, start, end, inBox), holders), picked);
    if (picked) touched.current.add(el);
  };

  const insert = (el: HTMLTextAreaElement, all: File[], picked = false, left: string[] = []) => {
    const refused = [...left, ...all.map(refusal).filter((r): r is string => !!r)];
    // Every file of this batch that is left out is named, now or when its upload fails later.
    failures.current = refused.map((r) => NOT_ADDED + r);
    setError(refused.length ? failureText(failures.current) : null);
    const files = all.filter((f) => !refusal(f));
    if (!files.length) return;
    const holders = files.map((f) => (isImageFile(f) ? `![uploading image ${++seq}…]()` : fileHolder(f.name, ++seq)));
    place(el, holders, picked);
    files.forEach(async (file, i) => {
      const token = holders[i];
      const abort = start(token);
      try {
        const { url, incomplete } = await api.uploadAttachment(file, abort.signal, () => wanted(token));
        // Before its line is in the text, so the tile that then appears knows it.
        if (incomplete) incompletePhotos.add(url);
        const md = isImageFile(file) ? `![image](${url})` : `[${cleanFileName(file.name)}](${url})`;
        finish(el, token, abort.signal.aborted ? "" : md);
      } catch (e: any) {
        finish(el, token, "", abort.signal.aborted || e.name === "AbortError" ? undefined : `${NOT_ADDED}${file.name || "image"}: ${e.message}`);
      }
    });
  };

  /** A chip's ✕: cancel the upload behind a placeholder, or drop an uploaded file's line from the text. */
  const remove = (token: string) => {
    const request = requests?.get(token);
    if (key && request) {
      request.abort();
      return finishUpload(key, token, "");
    }
    const abort = inFlight.current.get(token);
    if (abort) return abort.abort();
    const update = placement !== "inline" && !token.startsWith("!") ? placement : setValue;
    update(v => swapHolder(v, token, "", 0, 0).value);
  };

  /** Undo of files that typing took out: back at the end of what is in the box now, with the caret behind them.
   *  One that came back by itself (its label pasted, Cmd+Z) stays where it is. */
  const restore = (el: HTMLTextAreaElement, tokens: string[]) => edit(el, (v, start, end) => {
    const missing = tokens.filter((t) => !v.includes(t));
    return missing.length ? insertBlock(v, v.length, v.length, missing) : { value: v, start, end };
  }, true);

  const handlers = {
    onFocus: (e: React.FocusEvent<HTMLTextAreaElement>) => { touched.current.add(e.currentTarget); },
    onPaste: (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
      const files = Array.from(e.clipboardData?.files ?? []);
      if (!files.length) return;
      e.preventDefault();
      insert(e.currentTarget, files);
    },
    onDragOver: (e: React.DragEvent<HTMLTextAreaElement>) => {
      if (!Array.from(e.dataTransfer.items).some((i) => i.kind === "file")) return;
      e.preventDefault();
      setDragOver(true);
    },
    onDragLeave: () => setDragOver(false),
    onDrop: (e: React.DragEvent<HTMLTextAreaElement>) => {
      setDragOver(false);
      if (!e.dataTransfer.files.length) return;
      e.preventDefault();
      insert(e.currentTarget, Array.from(e.dataTransfer.files));
    },
  };

  /** For a box around a chat's field (`chat.target`): a file dropped anywhere in it goes in like a picked one. What the
   *  field took itself is left alone (`defaultPrevented`), and so are dragged words and what is dragged from inside. */
  const carriesFiles = (e: React.DragEvent) => e.dataTransfer.types.includes("Files") && !e.dataTransfer.types.includes(OWN_DRAG);
  const zone = {
    onDragStart: (e: React.DragEvent) => e.dataTransfer.setData(OWN_DRAG, "1"),
    onDragOver: (e: React.DragEvent) => {
      if (e.defaultPrevented || !carriesFiles(e)) return;
      e.preventDefault();
      setDragOver(true);
    },
    // From one part of the box to another it stays; off the field the field's own handler has just taken it away.
    onDragLeave: (e: React.DragEvent) => setDragOver(carriesFiles(e) && e.currentTarget.contains(e.relatedTarget as Node | null)),
    onDrop: (e: React.DragEvent) => {
      setDragOver(false);
      if (e.defaultPrevented || !carriesFiles(e)) return;
      e.preventDefault();
      const el = chat?.target?.current;
      if (el && e.dataTransfer.files.length) insert(el, Array.from(e.dataTransfer.files), true);
    },
  };

  /** Add images and files chosen in a file picker, or shared from another app (`left`: what was left out there, and why). */
  const pick = (el: HTMLTextAreaElement, files: File[], left?: string[]) => insert(el, files, true, left);

  // One screenshot at a time: a second click while the crosshair is open does nothing.
  const shooting = useRef(false);
  /**
   * The screenshot button: the server shows the Mac's crosshair and keeps the region as an attachment. A placeholder
   * stands in while the user drags, as for a picked image; Esc (cancelled) leaves nothing and says nothing.
   */
  const shoot = async (el: HTMLTextAreaElement) => {
    if (shooting.current) return;
    shooting.current = true;
    failures.current = [];
    setError(null);
    const holder = `![uploading image ${++seq}…]()`;
    place(el, [holder], true);
    const abort = start(holder);
    try {
      const r = await api.captureScreenshot(abort.signal);
      finish(el, holder, "url" in r ? `![image](${r.url})` : "");
    } catch (e: any) {
      finish(el, holder, "", abort.signal.aborted ? undefined : e.message);
    } finally {
      shooting.current = false;
    }
  };

  return {
    key, handlers, zone, pick, shoot, remove, restore, error: warning && error ? `${error}. ${warning}` : warning ?? error, dragOver,
    failed: chat?.failed,
    uploading: chat ? !!requests?.size || tokens.some(t => !chat.failed?.has(t)) : uploading,
    interrupted: !!warning || !!chat?.failed?.size,
    /** The files `error` names as left out, for `pick`'s `left` in a form that takes this one's place. */
    leftOut: () => (error ? failures.current.filter((f) => f.startsWith(NOT_ADDED)).map((f) => f.slice(NOT_ADDED.length)) : []),
    clearError: () => {
      if (warning) acknowledge(null);
      setError(null);
    },
  };
}
