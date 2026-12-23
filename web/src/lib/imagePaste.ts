import { imageIndex, imageNote } from "./imageLabels";
import { useLayoutEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { api } from "./api";
import { cleanFileName, fileHolder, isImageFile, refusal, uploadTokens } from "./attachText";
import { insertBlock, mapIndex, pickRange, swapHolder, type Edit } from "./imageText";
import { cancelUpload, cleanEditedUpload, startUpload, composers, finishUpload, pendingUploads, type UploadDraft } from "./chatUploads";

let seq = 0;

// New ticket keeps non-image files outside the description.
type SeparateFiles = Dispatch<SetStateAction<string>>;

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
      const before = imageNote(v);
      const start = mapIndex(shown, before.text, el.selectionStart);
      const end = mapIndex(shown, before.text, el.selectionEnd);
      const r = f(v, imageIndex(before, start, true, start !== end), imageIndex(before, end, true));
      const after = imageNote(r.value);
      caret.current = { el, value: after.text, start: imageIndex(after, r.start, false),
        end: imageIndex(after, r.end, false), picked };
      return r.value;
    });

  // Uploads in flight by placeholder, so a chip's ✕ can cancel one.
  const inFlight = useRef(new Map<string, AbortController>());

  const key = chat?.key;
  const tokens = chat ? uploadTokens(chat.text) : [];
  const previous = useRef(chat);
  const requests = key ? pendingUploads.get(key) : undefined;
  const abandoned = tokens.filter(t => !requests?.has(t));
  const damaged = requests && chat ? [...requests.keys()].filter(t => !chat.text.includes(t)) : [];
  const [warning, setWarning] = useState<string | null>(null);
  const noticeKey = key + ".upload-interrupted";
  const acknowledge = (message: string | null) => {
    setWarning(message);
    try {
      if (message) sessionStorage.setItem(noticeKey, "1");
      else sessionStorage.removeItem(noticeKey);
    } catch { /* storage unavailable */ }
  };
  const interrupted = "Upload interrupted. Attach missing files again.";
  useLayoutEffect(() => {
    if (!key) return;
    setError(null);
    setWarning(null);
    try {
      if (sessionStorage.getItem(noticeKey)) setWarning(interrupted);
    } catch { /* storage unavailable */ }
  }, [key]);
  useLayoutEffect(() => {
    if (!key) return;
    const before = previous.current;
    previous.current = chat;
    if (damaged.length) {
      for (const token of damaged) cancelUpload(key, token);
      acknowledge(interrupted);
      if (before?.key === key && chat) {
        const cleaned = cleanEditedUpload(before.text, chat.text, damaged);
        setValue(v => v === chat.text ? cleaned : v);
      }
    } else if (abandoned.length) {
      acknowledge(interrupted);
      setValue(v => abandoned.reduce((text, token) => swapHolder(text, token, "", 0, 0).value, v));
    }
    composers.set(key, (token, replacement, failure) => {
      if (failure) acknowledge(failure + " Attach the file again.");
      const el = chat?.target?.current;
      if (el) edit(el, (v, start, end) => swapHolder(v, token, replacement, start, end));
      else setValue(v => swapHolder(v, token, replacement, 0, 0).value);
    });
    return () => { composers.delete(key); };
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
    if (failure) setError(failure);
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
    setError(refused.length ? `Not added: ${refused.join("; ")}` : null);
    const files = all.filter((f) => !refusal(f));
    if (!files.length) return;
    const holders = files.map((f) => (isImageFile(f) ? `![uploading image ${++seq}…]()` : fileHolder(f.name, ++seq)));
    place(el, holders, picked);
    files.forEach(async (file, i) => {
      const token = holders[i];
      const abort = start(token);
      try {
        const { url } = await api.uploadAttachment(file, abort.signal);
        const md = isImageFile(file) ? `![image](${url})` : `[${cleanFileName(file.name)}](${url})`;
        finish(el, token, abort.signal.aborted ? "" : md);
      } catch (e: any) {
        finish(el, token, "", abort.signal.aborted ? undefined : `Not added: ${file.name || "image"}: ${e.message}`);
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
    handlers, pick, shoot, remove, error: warning ?? error, dragOver,
    uploading: chat ? !!requests?.size || tokens.length > 0 : uploading,
    interrupted: !!warning,
    clearError: () => {
      if (warning) acknowledge(null);
      setError(null);
    },
  };
}
