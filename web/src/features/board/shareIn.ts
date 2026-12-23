import { cleanFileName, isImageFile, refusal, uploadTokens } from "../../lib/attachText";
import type { TicketFields } from "./newTicketText";

/*
 * Shared from another app (Android: Share, then ckanban). The service worker (public/sw.js, same names and limits) keeps
 * the shared things in a cache of their own and opens the board at /?share=<id>; this takes them once, deletes them and
 * fills in New ticket, in the installed app only (useShareIn.ts). The worker drops a website's form, but everything here
 * is outside content: it only ever lands in the form's fields, and the user starts the ticket.
 */
const PATH = "/share-target";
const CACHE = "ckanban-share";
const KEEP_MS = 60 * 60 * 1000;
const MAX_TEXT = 20_000;
const ID = /^\d{13}-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

const DRAFT = "ckanban.shareDraft";

/** What a shared form attaches: the pictures, and what was left out and why. */
export interface SharedFiles { pictures: File[]; left: string[] }
export interface Shared extends SharedFiles { title: string; text: string; url: string }
/** A ticket being written; `outside`: it was itself filled in by a share, so it keeps saying so. */
export type Draft = TicketFields & { profile: string; files: string; outside: boolean; at: number };

const old = (id: string) => !(Math.abs(Date.now() - parseInt(id, 10)) < KEEP_MS);

/** Takes a share out of the browser's store: a second call, another tab or an hour later gets null. */
export async function takeShare(id: string): Promise<Shared | null> {
  if (!ID.test(id) || !("caches" in globalThis) || !(await caches.has(CACHE))) return null;
  const store = await caches.open(CACHE);
  const key = `${PATH}/${id}`;
  const found = await store.match(key);
  // Whoever deletes the entry has the share.
  if (!found || !(await store.delete(key)) || old(id)) return null;
  const kept: { title: string; text: string; url: string; files: { name: string; type: string; size: number; kept: boolean }[]; more: number } = await found.json();
  const pictures: File[] = [];
  const left: string[] = [];
  for (const [i, f] of kept.files.entries()) {
    const name = cleanFileName(f.name);
    const why = refusal({ ...f, name }) ?? (isImageFile(f) ? null : `${name}: only pictures can be shared`);
    const data = why || !f.kept ? null : await store.match(`${key}/${i}`);
    if (data) pictures.push(new File([await data.arrayBuffer()], name, { type: f.type }));
    else left.push(why ?? `${name}: it didn't arrive`);
    await store.delete(`${key}/${i}`);
  }
  if (kept.more > 0) left.push(`${kept.more} more (5 pictures at a time)`);
  if ([kept.title, kept.text, kept.url].some((t) => t.length > MAX_TEXT)) left.push("the end of the text (it is too long)");
  const cut = (t: string) => t.slice(0, MAX_TEXT);
  return { title: cut(kept.title), text: cut(kept.text), url: cut(kept.url), pictures, left };
}

/** Deletes a share and its pictures unread. */
export async function dropShare(id: string) {
  if (!ID.test(id) || !("caches" in globalThis) || !(await caches.has(CACHE))) return;
  const store = await caches.open(CACHE);
  for (const r of await store.keys()) if (new URL(r.url).pathname.split("/")[2] === id) await store.delete(r);
}

/** Deletes shares nobody took within the hour. The worker does the same when it gets a new one. */
export async function sweepShares() {
  if (!("caches" in globalThis) || !(await caches.has(CACHE))) return;
  const store = await caches.open(CACHE);
  for (const r of await store.keys()) if (old(new URL(r.url).pathname.split("/")[2] ?? "")) await store.delete(r);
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

export const dropDraft = () => drafts.set(DRAFT, null);

/**
 * While New ticket is open: keeps what is typed there each time the page goes out of sight, as it does when the user goes
 * to another app to share something. Back in sight or closed, the form itself has it.
 */
export function keepDraft(read: () => Omit<Draft, "at">) {
  const hide = () => {
    const d = read();
    // An upload cut off with the page is gone: leave its line out.
    const clean = (t: string) => uploadTokens(t).reduce((v, token) => v.replace(token, ""), t);
    const draft: Draft = { ...d, body: clean(d.body), files: clean(d.files), at: Date.now() };
    if (draft.title.trim() || draft.body.trim() || draft.files.trim()) drafts.set(DRAFT, JSON.stringify(draft));
  };
  const seen = () => (document.visibilityState === "hidden" ? hide() : dropDraft());
  document.addEventListener("visibilitychange", seen);
  window.addEventListener("pagehide", hide);
  window.addEventListener("pageshow", dropDraft);
  return () => {
    document.removeEventListener("visibilitychange", seen);
    window.removeEventListener("pagehide", hide);
    window.removeEventListener("pageshow", dropDraft);
    dropDraft();
  };
}

export function readDraft(): Draft | null {
  const saved = drafts.get(DRAFT);
  dropDraft();
  try {
    const d = saved && JSON.parse(saved);
    return d && [d.profile, d.title, d.body, d.files].every((v) => typeof v === "string") && Date.now() - d.at < KEEP_MS ? d : null;
  } catch {
    return null;
  }
}
