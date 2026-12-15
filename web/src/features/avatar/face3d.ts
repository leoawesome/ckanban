// The 3D faces' pictures for the page: the 3D module (three/avatar3d.ts) is loaded with import() on first use, baked
// mood loops are kept in memory and in IndexedDB across reloads (keyed by the artwork version, so new artwork bakes
// again), and every face hears when its picture is ready or when 3D can't run (then every face is flat).
// IndexedDB rather than Cache Storage: Cache Storage is missing on plain-http addresses (a phone on the home network).
import { useCallback, useEffect, useSyncExternalStore } from "react";
import { ART_VERSION } from "./three/version";
import { flatOnly, pictureKey, pictureSize, sortKept, type Support3D } from "./face3dPlan";
import type { AvatarMood } from "./avatarLook";

type Engine = typeof import("./three/avatar3d");

let support: Support3D = "unknown";
let engine: Promise<Engine | null> | null = null;
/** Pictures ready to show: key → blob: URL, already decoded so a face never shows an empty circle while it decodes. */
const ready = new Map<string, string>();
/** Pictures being read or baked (each key once). */
const asked = new Set<string>();
/** Kept pictures of this artwork version, listed at start and decoded only when a face first asks for one (a phone
 *  showing five faces decodes five, not every kept one). `at`: when it was last used (or baked). */
const kept = new Map<string, { png: Blob; at: number }>();
const keyListeners = new Map<string, Set<() => void>>();
const allListeners = new Set<() => void>();

function notify(key?: string) {
  if (key) for (const f of keyListeners.get(key) ?? []) f();
  else for (const set of keyListeners.values()) for (const f of set) f();
  if (!key) for (const f of allListeners) f();
}

// ---- IndexedDB: one store, key → { png, at }. Failures (private mode, blocked, missing) just mean no keeping ----

const DB = "ckanban-avatars", STORE = "pictures";
/** How many pictures are kept at all, the most recently used first. The keys are bounded anyway (12 animals × 6 moods
 *  × a few sizes per version); this keeps an odd mix of screens from piling up. */
const KEEP = 400;
/** A kept picture's use time is written again (with the picture: one record) at most this often, so a reload doesn't
 *  rewrite every picture it shows; the order only needs to be roughly right. */
const TOUCH_MS = 12 * 60 * 60 * 1000;

let dbp: Promise<IDBDatabase | null> | null = null;
function db(): Promise<IDBDatabase | null> {
  return (dbp ??= new Promise((res) => {
    try {
      if (typeof indexedDB === "undefined") return res(null);
      const r = indexedDB.open(DB, 1);
      r.onupgradeneeded = () => r.result.createObjectStore(STORE);
      r.onsuccess = () => res(r.result);
      r.onerror = r.onblocked = () => res(null);
    } catch {
      res(null);
    }
  }));
}
const done = <T>(r: IDBRequest<T>) => new Promise<T>((res, rej) => {
  r.onsuccess = () => res(r.result);
  r.onerror = () => rej(r.error);
});

async function keep(key: string, png: Blob) {
  try {
    const d = await db();
    d?.transaction(STORE, "readwrite").objectStore(STORE).put({ png, at: Date.now() }, key);
  } catch {}
}

async function forget(key: string) {
  try {
    const d = await db();
    d?.transaction(STORE, "readwrite").objectStore(STORE).delete(key);
  } catch {}
}

/** Decodes the image behind `url` so showing it paints at once; false when it can't be read (a broken or lost
 *  picture: WebKit can lose blobs kept in IndexedDB). */
function decode(url: string): Promise<boolean> {
  const img = new Image();
  if (img.decode) {
    img.src = url;
    return img.decode().then(() => true, () => false);
  }
  return new Promise((res) => {
    img.onload = () => res(true);
    img.onerror = () => res(false);
    img.src = url;
  });
}

/** At start: lists the kept pictures of this artwork version and drops other versions' (and the least used past
 *  KEEP). Nothing is decoded here: a face decodes its picture when it first asks (fetchPicture). Runs once, as soon as
 *  this file loads, so the list is ready before the board's tickets arrive. */
const startup: Promise<void> = (async () => {
  try {
    const d = await db();
    if (!d) return;
    const s = d.transaction(STORE, "readonly").objectStore(STORE);
    // Bounded by KEEP (sortKept drops the rest), so reading every record is fine. A record's png is a handle to the
    // stored file, not its pixels: nothing is decoded until a face asks.
    const [keys, vals] = await Promise.all([done(s.getAllKeys()), done(s.getAll())]);
    const entries = keys.map((k, i) => ({ key: String(k), at: Number((vals[i] as { at?: number })?.at) || 0, png: (vals[i] as { png?: Blob })?.png }));
    const { drop } = sortKept(entries, ART_VERSION, KEEP);
    if (drop.length) {
      const w = d.transaction(STORE, "readwrite").objectStore(STORE);
      for (const k of drop) w.delete(k);
    }
    const dropped = new Set(drop);
    for (const e of entries) if (!dropped.has(e.key) && e.png instanceof Blob) kept.set(e.key, { png: e.png, at: e.at });
  } catch {}
})();

// ---- The 3D module: loaded on first use; its support state decides flat or 3D for every face ----

function setSupport(s: Support3D) {
  if (s === support) return;
  const wasFlat = flatOnly(support);
  support = s;
  if (wasFlat !== flatOnly(s)) notify();
  else for (const f of allListeners) f();
}

/** The 3D module, loaded once (null if it can't load). Starting 3D (one WebGL context, a test picture) happens on the
 *  first bake or live view, not here. */
export function loadEngine(): Promise<Engine | null> {
  return (engine ??= import("./three/avatar3d").then((m) => {
    m.onSupport((s) => setSupport(s));
    return m;
  }, () => {
    setSupport("failed");
    return null;
  }));
}

/** Loads the module and starts 3D; null when 3D can't run (every face is then flat). */
export async function startEngine(): Promise<Engine | null> {
  const m = await loadEngine();
  if (!m) return null;
  const ok = m.start();
  setSupport(m.status().support);
  return ok || m.status().support === "lost" ? m : null;
}

async function fetchPicture(key: string, animal: string, mood: AvatarMood, px: number) {
  await startup;
  if (ready.has(key)) return;
  const k = kept.get(key);
  if (k) {
    kept.delete(key);
    const url = URL.createObjectURL(k.png);
    if (await decode(url)) {
      // Used this visit: keep it ahead of pictures nobody shows any more (KEEP drops the least recently used).
      if (Date.now() - k.at > TOUCH_MS) void keep(key, k.png);
      return show(key, url);
    }
    // Can't be read (lost or broken): forget it and bake it again, so the face doesn't stay an empty tile.
    URL.revokeObjectURL(url);
    void forget(key);
  }
  const m = await startEngine();
  if (!m) return;
  const s = await m.bakeStrip(animal, mood, px).catch(() => null);
  if (!s) return;
  void keep(key, s.blob);
  await decode(s.url);
  show(key, s.url);
}

function show(key: string, url: string) {
  ready.set(key, url);
  notify(key);
}

/** Asks for the picture (a kept one decoded, else baked); listeners of `key` hear when it is ready. */
function want(key: string, animal: string, mood: AvatarMood, px: number) {
  if (ready.has(key) || asked.has(key)) return;
  asked.add(key);
  void fetchPicture(key, animal, mood, px).finally(() => {
    // Not ready (3D off, or a lost context dropped the bake): may be asked again later, e.g. after 3D comes back.
    if (!ready.has(key)) asked.delete(key);
  });
}

const dpr = () => (typeof devicePixelRatio === "number" ? devicePixelRatio : 1);

/** The baked loop (a blob: URL) for this animal, mood and CSS size, or null while it is made or when 3D can't run
 *  (show the flat animal then). */
export function usePicture(animal: string, mood: AvatarMood, size: number, enabled = true): string | null {
  const px = pictureSize(size, dpr());
  const key = pictureKey(ART_VERSION, animal, mood, px);
  const subscribe = useCallback((f: () => void) => {
    let set = keyListeners.get(key);
    if (!set) keyListeners.set(key, (set = new Set()));
    set.add(f);
    return () => {
      set!.delete(f);
      if (!set!.size) keyListeners.delete(key);
    };
  }, [key]);
  const get = () => (!enabled || flatOnly(support) ? null : ready.get(key) ?? null);
  // The same answer drawn to markup (the tests): there is no server.
  const url = useSyncExternalStore(subscribe, get, get);
  useEffect(() => {
    if (enabled && !flatOnly(support)) want(key, animal, mood, px);
  }, [key, animal, mood, px, enabled]);
  return url;
}

/** Whether 3D works on this page as far as is known ("unknown" until the module has been loaded and started). */
export function useSupport3D(): Support3D {
  const get = () => support;
  return useSyncExternalStore(subscribeAll, get, get);
}
function subscribeAll(f: () => void) {
  allListeners.add(f);
  return () => void allListeners.delete(f);
}
