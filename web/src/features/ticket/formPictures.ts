/**
 * Pictures on their way into a question form's answers. They belong to the form's saved progress, not to the box on
 * screen: the user can go to another question or leave the ticket meanwhile, and a picture that arrives then is put in
 * the saved progress. A finished one is in the progress itself (`photos`, questionForms.ts).
 */
import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { api, type Question } from "../../lib/api";
import { isImageFile, refusal } from "../../lib/attachText";
import { failureText, incompletePhotos, NOT_ADDED } from "../../lib/chatUploads";
import { browserStore, loadSaved, save } from "../../lib/drafts";
import { withPhoto } from "./formPreview";
import { type Progress, questionSig, startProgress } from "./questionForms";

/** The box a picture or a failure belongs to: a question of these, or the note at the end (at -1). */
interface Place { questions: Question[]; at: number }
interface Upload extends Place { token: string; shown?: string; abort: AbortController }
interface Failure extends Place { text: string }
interface Held { uploads: readonly Upload[]; failed: readonly Failure[] }

const NONE: Held = { uploads: [], failed: [] };
const LOST = "A picture didn't finish uploading because the page was closed. Add it again.";

const held = new Map<string, Held>();
const listeners = new Set<() => void>();
type Receive = (upload: Upload, src: string) => void;
/** Forms on screen, by the key of their progress. */
const open = new Map<string, Set<Receive>>();
let seq = 0;

const sig = (p: Place) => (p.at < 0 ? "" : JSON.stringify(questionSig(p.questions[p.at])));
/** Which box of these questions it belongs to: the form may have been asked again with other questions around it. Null: none. */
function placeIn(questions: Question[], p: Place): number | null {
  if (p.at < 0) return -1;
  const same = (at: number) => !!questions[at] && sig({ questions, at }) === sig(p);
  if (same(p.at)) return p.at;
  const at = questions.findIndex((_, i) => same(i));
  return at < 0 ? null : at;
}

/** What this tab was uploading, so a reload can say that it was cut off. */
const underwayKey = (key: string) => `${key}.uploading`;
function change(key: string, fn: (h: Held) => Held) {
  const next = fn(held.get(key) ?? NONE);
  if (next.uploads.length || next.failed.length) held.set(key, next);
  else held.delete(key);
  try {
    if (next.uploads.length) sessionStorage.setItem(underwayKey(key), JSON.stringify([...new Set(next.uploads.map(sig))]));
    else sessionStorage.removeItem(underwayKey(key));
  } catch { /* storage unavailable */ }
  listeners.forEach((f) => f());
}

/** The form this upload belongs to now: it moves along when the form is asked again (movePictures). Null: cancelled. */
const keyOf = (token: string) => [...held].find(([, h]) => h.uploads.some((u) => u.token === token))?.[0] ?? null;

function finish(token: string, src: string | null, failure?: string) {
  const key = keyOf(token);
  if (key === null) return;
  const upload = held.get(key)!.uploads.find((u) => u.token === token)!;
  if (src) {
    const forms = open.get(key);
    if (forms?.size) forms.forEach((f) => f(upload, src));
    else if (!key.startsWith(HERE)) {
      const { questions, at, shown } = upload;
      save(browserStore(), key, withPhoto(startProgress(questions, loadSaved<Progress>(browserStore(), key)), questions, at, src, shown));
    }
  }
  change(key, (h) => ({
    uploads: h.uploads.filter((u) => u !== upload),
    failed: failure ? [...h.failed, { questions: upload.questions, at: upload.at, text: failure }] : h.failed,
  }));
}

const why = (f: File) => (isImageFile(f) ? refusal(f) : `${f.name || "file"}: only pictures can be added here (PNG, JPG, GIF or WebP)`);

function add(key: string, place: Place, files: File[], shown?: string) {
  const good = files.filter((f) => !why(f));
  const uploads = good.map((): Upload => ({ ...place, shown, token: `![uploading image ${++seq}…]()`, abort: new AbortController() }));
  change(key, (h) => ({
    uploads: [...h.uploads, ...uploads],
    // The next try takes away what the last one said.
    failed: [...h.failed.filter((f) => placeIn(place.questions, f) !== place.at), ...files.flatMap((f) => (why(f) ? [{ ...place, text: NOT_ADDED + why(f) }] : []))],
  }));
  good.forEach(async (file, i) => {
    const { token, abort } = uploads[i];
    try {
      const { url, incomplete } = await api.uploadAttachment(file, abort.signal, async () => keyOf(token) !== null);
      // Before the picture is in the form, so the tile that then appears knows it.
      if (incomplete) incompletePhotos.add(url);
      finish(token, url);
    } catch (e) {
      finish(token, null, `${NOT_ADDED}${file.name || "picture"}: ${(e as Error).message}`);
    }
  });
}

function cancel(token: string) {
  const key = keyOf(token);
  if (key === null) return;
  const upload = held.get(key)!.uploads.find((u) => u.token === token)!;
  change(key, (h) => ({ ...h, uploads: h.uploads.filter((u) => u !== upload) }));
  upload.abort.abort();
}

/** The form is answered: nothing more goes into it. */
export function dropPictures(key: string) {
  for (const u of held.get(key)?.uploads ?? []) u.abort.abort();
  if (held.has(key)) change(key, () => NONE);
}

/** The next form took over the progress of the one before (`carriedProgress`): what is still uploading goes with it. */
export function movePictures(from: string, to: string) {
  const was = held.get(from);
  if (!was || from === to) return;
  change(from, () => NONE);
  change(to, (h) => ({ uploads: [...h.uploads, ...was.uploads], failed: [...h.failed, ...was.failed] }));
}

/** Key of a form that keeps nothing: its pictures live as long as it is on screen. */
export const HERE = "here:";

/** The pictures of a form on screen. key: of its saved progress, or HERE and a name; null: the form is closed. */
export function useFormPictures(key: string | null, questions: Question[], receive: (at: number, src: string, shown?: string) => void) {
  const now = useSyncExternalStore((f) => { listeners.add(f); return () => { listeners.delete(f); }; }, () => (key && held.get(key)) || NONE);
  const latest = useRef({ questions, receive });
  latest.current = { questions, receive };
  useEffect(() => {
    if (!key) return;
    const take: Receive = (u, src) => {
      const at = placeIn(latest.current.questions, u);
      if (at !== null) latest.current.receive(at, src, u.shown);
    };
    const forms = open.get(key) ?? new Set();
    open.set(key, forms.add(take));
    if (!held.has(key)) {
      let cut: unknown = null;
      try { cut = JSON.parse(sessionStorage.getItem(underwayKey(key)) ?? "null"); } catch { /* storage unavailable */ }
      if (Array.isArray(cut)) {
        const { questions: qs } = latest.current;
        const places = [-1, ...qs.keys()].map((at): Place => ({ questions: qs, at })).filter((p) => cut.includes(sig(p)));
        change(key, (h) => ({ ...h, failed: places.map((p) => ({ ...p, text: LOST })) }));
      }
    }
    return () => {
      forms.delete(take);
      if (!forms.size) open.delete(key);
      if (key.startsWith(HERE)) dropPictures(key);
    };
  }, [key]);
  return useMemo(() => ({
    /** A picture is on its way: the answers can't be sent yet. */
    uploading: now.uploads.some((u) => placeIn(questions, u) !== null),
    /** What belongs to question `at` (-1: the note): the markers of its uploads, and what went wrong. */
    of(at: number): { uploads: string[]; error: string | null } {
      const failed = now.failed.filter((f) => placeIn(questions, f) === at).map((f) => f.text);
      return { uploads: now.uploads.filter((u) => placeIn(questions, u) === at).map((u) => u.token), error: failed.length ? failureText([...new Set(failed)]) : null };
    },
    add: (at: number, files: File[], shown?: string) => { if (key) add(key, { questions, at }, files, shown); },
    cancel,
  }), [now, questions, key]);
}
