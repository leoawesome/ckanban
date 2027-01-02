import { cleanFileName, extOf, refusal, uploadTokens } from "../../lib/attachText";
import { isStandalone } from "../helper/push";
import type { TicketFields } from "./newTicketText";

// Android shares are read without consuming them. useShareIn owns the pick until delivery or discard.
const PATH = "/share-target";
const CACHE = "ckanban-share";
export const KEEP_MS = 60 * 60 * 1000;
const MAX_TEXT = 20_000;
const ID = /^\d{13}-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** One draft a board, by the board's slug. */
const DRAFT = "ckanban.shareDraft";
const TAB = "ckanban.tab";

/** What a shared form attaches: the files, and what was left out and why. */
export interface SharedFiles {
  delivery?: { id: string; files: File[]; parts: import("./sharedDraft").Part[]; done: () => void };
  pictures: File[];
  left: string[];
}
export interface Shared extends SharedFiles { title: string; text: string; url: string }
/**
 * A ticket being written; `outside`: it was itself filled in by a share, so it keeps saying so. `form` is the window it
 * was typed in. `left` (its page is gone), `tab` and `app` say who may offer it again: see keptDraft.
 */
export type Draft = TicketFields & { profile: string; files: string; outside: boolean; at: number; form: string; tab: string | null; app: boolean; left: boolean; lost?: Lost };
/** Uploads that were cut off with the page. */
export interface Lost { photos: number; files: number }

export const expired = (id: string) => !(Math.abs(Date.now() - parseInt(id, 10)) < KEEP_MS);

// Android content providers sometimes give Chrome a display name without a suffix.
const endings: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "application/pdf": "pdf",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/mp4": "m4a",
  "audio/x-m4a": "m4a",
  "audio/m4a": "m4a",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/ogg": "ogg",
  "application/ogg": "ogg",
  "audio/opus": "opus",
  "video/mp4": "mp4",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
  "text/plain": "txt",
  "text/markdown": "md",
  "text/csv": "csv",
  "text/tab-separated-values": "tsv",
  "text/javascript": "js",
  "text/jsx": "jsx",
  "text/typescript": "ts",
  "text/tsx": "tsx",
  "text/x-python": "py",
  "text/x-ruby": "rb",
  "text/x-go": "go",
  "text/x-java-source": "java",
  "text/x-c": "c",
  "text/x-c++": "cpp",
  "text/x-csharp": "cs",
  "text/x-php": "php",
  "text/x-swift": "swift",
  "text/x-kotlin": "kt",
  "text/x-rust": "rs",
  "text/html": "html",
  "text/css": "css",
  "text/yaml": "yaml",
  "text/xml": "xml",
  "text/x-ini": "ini",
  "text/x-log": "log",
  "text/x-sql": "sql",
  "text/x-shellscript": "sh",
  "application/json": "json",
  "application/javascript": "js",
  "application/typescript": "ts",
  "application/x-yaml": "yaml",
  "application/yaml": "yaml",
  "application/xml": "xml",
  "application/toml": "toml",
  "application/sql": "sql",
  "application/x-sh": "sh",
  "application/x-httpd-php": "php",
};

function fileName(f: { name: string; type: string }) {
  const name = cleanFileName(f.name);
  const ext = Object.hasOwn(endings, f.type.split(";")[0]) ? endings[f.type.split(";")[0]] : "";
  return ext && !extOf(name) ? name.replace(/\.$/, "").slice(0, 119 - ext.length) + "." + ext : name;
}

export const sharePath = (id: string) => `${PATH}/${id}`;
export const shareCache = () => caches.open(CACHE);
// A page of ids only. The worker fills this index after it has stored every file.
async function indexed<T>(request: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(CACHE, 1);
    open.onupgradeneeded = () => open.result.createObjectStore("waiting");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction("waiting", "readwrite");
      const r = request(tx.objectStore("waiting"));
      tx.oncomplete = () => resolve(r.result);
      tx.onabort = () => reject(tx.error);
      db.close();
    };
  });
}

export async function waitingShares(after?: string) {
  if (!("caches" in globalThis) || !(await caches.has(CACHE))) return [];
  if (typeof indexedDB !== "undefined") {
    const ids = await indexed(store => store.getAllKeys(after ? IDBKeyRange.lowerBound(after, true) : undefined, 16));
    return ids.map(String).filter(id => ID.test(id));
  }
  // Older cache-only browsers.
  const keys = await (await shareCache()).keys();
  return keys.map(r => new URL(r.url).pathname.slice(PATH.length + 1))
    .filter(id => ID.test(id) && (!after || id > after)).sort().slice(0, 16);
}

export async function takeShare(id: string): Promise<Shared | null> {
  if (!ID.test(id) || !("caches" in globalThis) || !(await caches.has(CACHE))) return null;
  const store = await caches.open(CACHE);
  const key = `${PATH}/${id}`;
  const found = await store.match(key);
  if (!found || (expired(id) && !(await store.match(key + "/picked")))) return null;
  const kept: { title: string; text: string; url: string; files: { name: string; type: string; size: number; kept: boolean }[]; more: number; extra?: string[] } = await found.json();
  const pictures: File[] = [];
  const left: string[] = [];
  for (const [i, f] of kept.files.entries()) {
    const name = fileName(f);
    const why = refusal({ ...f, name });
    const data = why || !f.kept ? null : await store.match(`${key}/${i}`);
    if (data) pictures.push(new File([await data.blob()], name, { type: f.type }));
    else left.push(why ?? `${name}: it didn't arrive`);
  }
  for (const name of kept.extra ?? []) left.push(`${cleanFileName(name)}: 5 files at a time`);
  if (kept.more > 0) left.push(`${kept.more} more (5 files at a time)`);
  if ([kept.title, kept.text, kept.url].some((t) => t.length > MAX_TEXT)) left.push("the end of the text (it is too long)");
  const cut = (t: string) => t.slice(0, MAX_TEXT);
  return { title: cut(kept.title), text: cut(kept.text), url: cut(kept.url), pictures, left };
}

/** Deletes a share and its pictures unread. */
export async function dropShare(id: string) {
  if (!ID.test(id) || !("caches" in globalThis) || !(await caches.has(CACHE))) return;
  const store = await caches.open(CACHE);
  // Remove the index first. A reload during cleanup must never offer the share again.
  await store.delete(sharePath(id));
  if (typeof indexedDB !== "undefined") await indexed(store => store.delete(id));
  for (const part of ["0", "1", "2", "3", "4", "picked"]) await store.delete(sharePath(id) + "/" + part);
}

/** Deletes shares nobody took within the hour. The worker does the same when it gets a new one. */
export async function sweepShares() {
  if (!("caches" in globalThis) || !(await caches.has(CACHE))) return;
  const store = await caches.open(CACHE);
  for (const id of await waitingShares()) if (expired(id) && !(await store.match(sharePath(id) + "/picked"))) await dropShare(id);
}

/** localStorage or sessionStorage, whichever is given; nothing breaks where the browser refuses it. */
export const stored = (where: () => Storage) => ({
  get(key: string) { try { return where().getItem(key); } catch { return null; } },
  set(key: string, v: string | null) {
    try { if (v === null) where().removeItem(key); else where().setItem(key, v); } catch { /* storage unavailable */ }
  },
});
// Not the tab's own storage: Android closes the app's window and opens a new one for a share.
const drafts = stored(() => localStorage);

const session = stored(() => sessionStorage);
const newId = () => Math.random().toString(36).slice(2);
/** This tab, also after a reload. */
export function tabId(): string | null {
  if (!session.get(TAB)) session.set(TAB, newId());
  return session.get(TAB);
}

/** Every board's draft that is still good: an hour old at most. */
function allDrafts(): Record<string, Draft> {
  try {
    const saved = JSON.parse(drafts.get(DRAFT) ?? "{}") as Record<string, Draft> | Draft;
    // Until 24 Dec 2026 it was one draft for all boards: a page of that version may have left it.
    const all: [string, Draft][] = typeof saved.profile === "string" ? [[saved.profile, saved as Draft]] : Object.entries(saved);
    return Object.fromEntries(all.filter(([slug, d]) => d?.profile === slug && [d.title, d.body, d.files].every((v) => typeof v === "string")
      && Date.now() - d.at < KEEP_MS));
  } catch {
    return {};
  }
}
const setDrafts = (all: Record<string, Draft>) => drafts.set(DRAFT, Object.keys(all).length ? JSON.stringify(all) : null);

/** The text to keep: an upload cut off with the page is gone, so its line is left out and counted (`before`: those
 *  already missing when the form opened). */
export function cleanDraft(d: { body: string; files: string }, before?: Lost): { body: string; files: string; lost?: Lost } {
  const tokens = uploadTokens(d.body + d.files);
  const clean = (t: string) => tokens.reduce((v, token) => v.replace(token, ""), t);
  const photos = (before?.photos ?? 0) + tokens.filter((t) => t.startsWith("!")).length;
  const files = (before?.files ?? 0) + tokens.filter((t) => !t.startsWith("!")).length;
  return { body: clean(d.body), files: clean(d.files), ...(photos + files ? { lost: { photos, files } } : {}) };
}

/** "1 photo didn't get up. Add it again." */
export function lostWords({ photos, files }: Lost): string {
  const some = (n: number, what: string) => (n ? [`${n} ${what}${n > 1 ? "s" : ""}`] : []);
  return `${[...some(photos, "photo"), ...some(files, "file")].join(" and ")} didn't get up. Add ${photos + files > 1 ? "them" : "it"} again.`;
}

/** Deletes a window's draft; another window's on the same board stays. */
export function dropDraft({ profile, form }: Pick<Draft, "profile" | "form">) {
  const { [profile]: d, ...others } = allDrafts();
  if (d?.form === form) setDrafts(others);
}

/** Deletes drafts nobody came back to within the hour. */
export const sweepDrafts = () => setDrafts(allDrafts());

/**
 * While New ticket is open: keeps what is typed there each time the page goes out of sight, as it does when the user goes
 * to another app to share something, or reloads. Back in sight or closed, the form itself has it. `read` gives null while
 * the ticket is being saved or its save got no answer (unsentTicket.ts has it then), so a saved one can't come back. `from`: the draft this form opened with, taken over here. Returns what to call as the form closes: `stay` keeps the words, as when its page goes.
 */
export function keepDraft(read: () => Pick<Draft, "profile" | "title" | "body" | "files" | "outside" | "lost"> | null, from?: Draft | null) {
  if (from) dropDraft(from);
  const form = newId();
  let profile = "";
  // A reload tells both ways, in either order: once the page is left, it stays left.
  let left = false;
  const hide = () => {
    const d = read();
    if (!d) return;
    const draft: Draft = { ...d, ...cleanDraft(d, d.lost), at: Date.now(), form, tab: tabId(), app: isStandalone(), left };
    profile = d.profile;
    if (draft.title.trim() || draft.body.trim() || draft.files.trim() || draft.lost) {
      setDrafts({ ...allDrafts(), [profile]: draft });
      return allDrafts()[profile]?.form === form;
    }
    drop();
    return true;
  };
  const drop = () => dropDraft({ profile, form });
  // A shared form is also checkpointed while visible. A crash need not send pagehide.
  const seen = () => (document.visibilityState === "hidden" || read()?.outside ? hide() : drop());
  const leave = () => { left = true; hide(); };
  const back = () => { left = false; seen(); };
  document.addEventListener("visibilitychange", seen);
  window.addEventListener("pagehide", leave);
  window.addEventListener("pageshow", back);
  let closed = false;
  const close = (stay = false) => {
    if (closed) return;
    closed = true;
    document.removeEventListener("visibilitychange", seen);
    window.removeEventListener("pagehide", leave);
    window.removeEventListener("pageshow", back);
    if (stay) leave();
    else drop();
  };
  return Object.assign(close, { checkpoint: hide, drop });
}

/**
 * The words a New ticket on this board was cut off with, for the next one there (keepDraft then takes them over). Not
 * those of a window still open in another tab: only once its page is gone, or when it was this tab, or both are the
 * installed app, which has one window (a phone ends it out of sight without a word).
 */
export function keptDraft(profile: string): Draft | null {
  const d = allDrafts()[profile];
  return d && (d.left || (!!d.tab && d.tab === tabId()) || (d.app && isStandalone())) ? d : null;
}

/** For a share: the newest draft, whichever board it is on. It stays stored until the user has said what to do with it. */
export function readDraft(): Draft | null {
  return Object.values(allDrafts()).sort((a, b) => b.at - a.at)[0] ?? null;
}
