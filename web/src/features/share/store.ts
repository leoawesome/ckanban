// What is shared by link now, on every board of this Mac, and which sharing window is open. One store: the bar, the cards,
// the ticket's head, its chat and the banner all read it.
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { api, NotStarted, onReconnect, subscribe, type ShareMessage, type SharesState, type ShareView } from "../../lib/api";
import { setBeforeDone } from "../../lib/api/client";
import { needsOwner } from "./shareText";

interface State extends SharesState {
  /** false: not asked yet, or a board from before sharing. Nothing about sharing shows then. */
  known: boolean;
}

const NOTHING: State = { shares: [], address: { state: "none", hostname: null }, ownerName: null, unsaved: false, known: false };
let state = NOTHING;
const subs = new Set<() => void>();
const emit = () => { for (const f of [...subs]) f(); };
const listen = (f: () => void) => { subs.add(f); return () => { subs.delete(f); }; };
const set = (next: Partial<State>) => { state = { ...state, ...next }; emit(); };

/** A message that is still being checked isn't waiting for the user: no card, banner or button for it. */
const settled = (s: ShareView): ShareView => (s.waiting.every(needsOwner) ? s : { ...s, waiting: s.waiting.filter(needsOwner) });

export const sharesNow = () => state;
export const useShares = (): State => useSyncExternalStore(listen, sharesNow, sharesNow);

export const shareOf = (slug: string, ticketId: string): ShareView | null =>
  state.shares.find((s) => s.profile === slug && s.ticketId === ticketId) ?? null;
/** The ticket's share. The same object until something about it changes. */
export const useShareOf = (slug: string, ticketId: string): ShareView | null =>
  useSyncExternalStore(listen, () => shareOf(slug, ticketId), () => null);

/** An answer that holds one share: shown at once, before the event says the same. */
export function putShare(got: ShareView) {
  const share = settled(got);
  const at = state.shares.findIndex((s) => s.id === share.id);
  set({ shares: at < 0 ? [...state.shares, share] : state.shares.map((s, i) => (i === at ? share : s)) });
}
export const dropShare = (id: string) => set({ shares: state.shares.filter((s) => s.id !== id) });

/** Lets somebody in, or not. They changed their name since this page showed it: the new one shows, and the error says so. */
export async function answerJoin(s: ShareView, person: string, name: string, answer: "let-in" | "not-now") {
  try {
    putShare((await api.answerJoin(s.profile, s.ticketId, person, name, answer)).share);
  } catch (e: any) {
    if (e?.status === 409 && e.body?.share) putShare(e.body.share);
    throw e;
  }
}

/** Messages the board just answered with: gone from `waiting` when they don't wait any more. */
export function putWaiting(slug: string, ticketId: string, messages: ShareMessage[]) {
  const share = shareOf(slug, ticketId);
  if (!share) return;
  const waiting = share.waiting.filter((m) => !messages.some((x) => x.id === m.id));
  putShare({ ...share, waiting: [...waiting, ...messages.filter(needsOwner)].sort((a, b) => a.at.localeCompare(b.at)) });
}

let asked = 0;
async function load() {
  const n = ++asked;
  try {
    const now = await api.shares();
    if (n !== asked || !Array.isArray(now?.shares)) return;
    forgetLinks(now.shares);
    set({ ...now, shares: now.shares.map(settled), unsaved: !!now.unsaved, known: true });
  } catch (e: any) {
    // A board from before sharing (404): nothing shows. Anything else: it comes back on its own (onReconnect).
    if (n === asked && e?.status === 404) set(NOTHING);
  }
}

/** Once, at the app's root: keeps the store in step with the board. */
export function useSharesSync() {
  useEffect(() => {
    void load();
    const off = [
      onReconnect(() => void load()),
      subscribe((e) => {
        if (e.type !== "shares.updated") return;
        asked++;
        forgetLinks(e.shares);
        set({ shares: e.shares.map(settled), address: e.address, ownerName: e.ownerName, unsaved: !!e.unsaved, known: true });
      }),
    ];
    setBeforeDone(askDone);
    return () => { off.forEach((f) => f()); setBeforeDone(null); };
  }, []);
}

// ---- the link ----
// The board keeps only the secret's fingerprint, so it gives a link out once. The browser that made it keeps it for Copy.

const LINKS = "ckanban.shareLinks";
const readLinks = (): Record<string, string> => {
  try {
    const v = JSON.parse(localStorage.getItem(LINKS) ?? "{}");
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
};
const writeLinks = (links: Record<string, string>) => {
  try {
    if (Object.keys(links).length) localStorage.setItem(LINKS, JSON.stringify(links));
    else localStorage.removeItem(LINKS);
  } catch { /* no storage: this browser can't copy it later */ }
};
export function keepLink(shareId: string, link: string) {
  writeLinks({ ...readLinks(), [shareId]: link });
  emit();
}
/** Links of shares that ended open nothing any more. */
function forgetLinks(shares: ShareView[]) {
  const all = readLinks(), live = Object.fromEntries(Object.entries(all).filter(([id]) => shares.some((s) => s.id === id)));
  if (Object.keys(live).length !== Object.keys(all).length) writeLinks(live);
}
export const linkOf = (shareId: string): string | null => readLinks()[shareId] ?? null;
export const useLinkOf = (shareId: string): string | null => useSyncExternalStore(listen, () => linkOf(shareId), () => null);

// ---- the open window ----

export type ShareWindow =
  /** ai: "@pip", who works on the ticket. */
  | { kind: "share" | "setup"; slug: string; ticketId: string; ai: string }
  | { kind: "people"; slug: string; ticketId: string; copied?: boolean }
  /** back: the window under it, which Keep sharing returns to. */
  | { kind: "stop"; slug: string; ticketId: string; back?: ShareWindow }
  | { kind: "finish"; slug: string; ticketId: string; answer: (yes: boolean) => void }
  | { kind: "all" };

let win: ShareWindow | null = null;
export const openShareWindow = (w: ShareWindow | null) => { win = w; emit(); };
export const useShareWindow = () => useSyncExternalStore(listen, () => win, () => null);

/** Share on a ticket: its window, or the one about the board's web address while there is none. */
export const openShare = (slug: string, ticketId: string, ai: string) =>
  openShareWindow(shareOf(slug, ticketId) ? { kind: "people", slug, ticketId }
    : { kind: state.address.state === "none" ? "setup" : "share", slug, ticketId, ai });

// ---- Done ends sharing ----

/** Yes was said a moment ago: the save that follows doesn't ask again. */
const said = new Set<string>();
let doneToast = () => {};
export const onSharedDone = (fn: () => void) => { doneToast = fn; };

/**
 * Marking a ticket done by hand ends its sharing, so the board asks first while someone is in it. Null: nothing to ask.
 * `api.updateTicket` calls it on every way to Done; a page that shows Done before the board has it asks here first.
 */
export function askDone(slug: string, id: string): Promise<() => void> | null {
  const key = `${slug}/${id}`;
  const share = shareOf(slug, id);
  if (!share) return null;
  if (!share.people.length || said.delete(key)) return Promise.resolve(() => doneToast());
  return new Promise((yes, no) => openShareWindow({
    kind: "finish", slug, ticketId: id,
    answer: (ok) => {
      openShareWindow(null);
      if (ok) yes(() => doneToast());
      else no(new NotStarted());
    },
  }));
}

/** For a page that shows Done at once: false when the user said Not yet. */
export async function maySetDone(slug: string, id: string): Promise<boolean> {
  if (!shareOf(slug, id)?.people.length) return true;
  try {
    await askDone(slug, id);
    said.add(`${slug}/${id}`);
    return true;
  } catch {
    return false;
  }
}

/** The people in a share by their id, for the chat. */
export const usePeople = (share: ShareView | null) => useMemo(() => new Map((share?.people ?? []).map((p) => [p.id, p])), [share]);

// ---- which shared cards are on screen (CardShare.tsx), for the banner ----

let cardsSeen: ReadonlySet<string> = new Set();
export function noteCardSeen(shareId: string, on: boolean) {
  if (cardsSeen.has(shareId) === on) return;
  const next = new Set(cardsSeen);
  if (on) next.add(shareId);
  else next.delete(shareId);
  cardsSeen = next;
  emit();
}
export const useCardsSeen = () => useSyncExternalStore(listen, () => cardsSeen, () => cardsSeen);
