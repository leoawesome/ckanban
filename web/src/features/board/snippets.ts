import { useEffect, useState } from "react";
import { api, onReconnect, subscribe, type Snippet, type SnippetInput } from "../../lib/api";

// One fetch per board, shared by every composer on screen; refetched when snippets change anywhere.
type BoardRows = { byId: Map<string, Snippet>; list?: Snippet[] };
const cache = new Map<string, BoardRows>();
const watchers = new Set<() => void>();
let wired = false;

function refetchAll() {
  for (const slug of [...cache.keys()]) load(slug);
}

const latest = new Map<string, Map<string, Snippet>>();

// IDs are shared across boards. Keep the lock beyond the lifetime of a dialog.
const pending = new Set<string>();
export const snippetSaving = (id: string) => pending.has(id);

function notify() {
  for (const fn of watchers) fn();
}

function load(slug: string): Promise<void> {
  // Merge writes accepted during this read, even on a board with no cache yet.
  const request = new Map<string, Snippet>();
  latest.set(slug, request);
  return api.snippets(slug).then((list) => {
    if (latest.get(slug) !== request) return;
    const rows = { byId: new Map(list.map(s => [s.id, s])), list };
    for (const saved of request.values()) applySaved(slug, rows, saved);
    cache.set(slug, rows);
    notify();
  }).catch(() => {}).finally(() => {
    if (latest.get(slug) === request) latest.delete(slug);
  });
}

export async function updateSnippet(slug: string, id: string, input: SnippetInput) {
  if (pending.has(id)) return;
  pending.add(id);
  notify();
  try {
    const saved = await api.updateSnippet(id, input);
    snippetSaved(slug, saved);
    return saved;
  } finally {
    pending.delete(id);
    notify();
  }
}

// Update only this ID. Rebuild the list lazily on boards that actually display it.
function applySaved(board: string, rows: BoardRows, saved: Snippet) {
  if (saved.scope === "global" || saved.scope === board) rows.byId.set(saved.id, saved);
  else if (!rows.byId.delete(saved.id)) return;
  rows.list = undefined;
}

/** Publish the accepted row before unlocking, including visibility changes on other open boards. */
export function snippetSaved(slug: string, saved: Snippet) {
  for (const read of latest.values()) read.set(saved.id, saved);
  for (const [board, rows] of cache) applySaved(board, rows, saved);
  notify();
  void load(slug);
}

export const reloadSnippets = load;

/** Global snippets plus this board's. null while loading. */
export function useSnippets(slug: string): Snippet[] | null {
  const [, bump] = useState(0);
  useEffect(() => {
    if (!wired) {
      wired = true;
      subscribe((e) => e.type === "snippets.updated" && refetchAll());
      onReconnect(refetchAll);
    }
    const fn = () => bump((n) => n + 1);
    watchers.add(fn);
    if (!cache.has(slug)) load(slug);
    return () => { watchers.delete(fn); };
  }, [slug]);
  const rows = cache.get(slug);
  if (!rows) return null;
  return rows.list ??= Array.from(rows.byId.values());
}

/** The window event App listens to for opening the Snippets window (the phone strip's Edit button). */
export const OPEN_SNIPPETS_EVENT = "ckanban:open-snippets";
export const openSnippets = () => window.dispatchEvent(new CustomEvent(OPEN_SNIPPETS_EVENT));

