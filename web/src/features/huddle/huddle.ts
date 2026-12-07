import { useCallback, useEffect, useRef, useState } from "react";
import { api, onReconnect, subscribe, type Huddle, type HuddleMessage } from "../../lib/api";
import { AVATAR_COLORS } from "../avatar/avatar";
import { DEFAULT_BUDGET, huddleIdle, huddlePlan } from "./huddleText";
import { mergeMessages, pickHuddle, ticketHuddles, upsertHuddle, withActivity } from "./huddleText";

export { huddleIdle, IDLE_HUDDLE_MS } from "./huddleText";
export { BIG_CONTEXT_TOKENS, brakeLabel, contextText, dollars, guestTickets, huddleRound, huddleTitle, idleFor, quietLabel, roundTag, sortHuddles } from "./huddleText";
export { handleInitials, isForYou, MODE_LABEL, modeLabel, mentionCandidates, mentionQuery, participantActivity, sourceLabel, untaggedHint } from "./huddleText";

/** Participants that count toward the cap (everyone but the user). */
export const members = (h: Huddle) => h.participants.filter((p) => p.kind !== "human");

/** What the huddle's agents have spent so far. */
export const huddleCost = (h: Huddle) => h.participants.reduce((s, p) => s + (p.costUsd ?? 0), 0);

/** What the huddle used, in % of the 5-hour window (measured, else its dollars at the rate); null when unknown. */
export const huddleUsed = (h: Huddle, rate: number | null) => huddlePlan(h, huddleCost(h), h.maxCostUsd ?? DEFAULT_BUDGET, rate).used;

/** Stable avatar color per handle; the coordinator gets the accent. */
export function handleColor(handle: string): string {
  if (handle === "main") return "var(--accent)";
  if (handle === "you") return "var(--muted)";
  let h = 0x811c9dc5;
  // Numbered copies (qa-1, qa-2) share their role's color.
  for (const c of handle.replace(/-\d+$/, "")) h = Math.imul(h ^ c.charCodeAt(0), 0x01000193);
  return AVATAR_COLORS[(h >>> 0) % AVATAR_COLORS.length];
}

export interface HuddleState {
  /** The huddle shown: the one picked, else the ticket's open one, else its newest. */
  huddle: Huddle | null;
  /** Every huddle the ticket hosted (its rounds), newest first. */
  list: Huddle[];
  /** The one shown when nothing is picked (the tab's counts and the chat's huddle cards follow this one). */
  latest: Huddle | null;
  messages: HuddleMessage[];
  hasMore: boolean;
  loaded: boolean;
  error: string | null;
  reload: () => Promise<void>;
  loadEarlier: () => Promise<void>;
}

/**
 * The ticket's huddles, and the picked one (`huddleId`, else the default) with its messages. Only the shown huddle's
 * huddle.message / huddle.activity events reach its feed; huddle.updated keeps the whole list current.
 */
export function useHuddle(slug: string, ticketId: string, huddleId: string | null = null): HuddleState {
  const [list, setList] = useState<Huddle[]>([]);
  const [huddle, setHuddle] = useState<Huddle | null>(null);
  const [messages, setMessages] = useState<HuddleMessage[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const idRef = useRef<string | null>(null);
  const listRef = useRef<Huddle[] | null>(null);
  const pickRef = useRef(huddleId);
  pickRef.current = huddleId;
  const seq = useRef(0);

  // fetchList: false when only the pick changed (the list is already here).
  const load = useCallback(async (fetchList: boolean) => {
    const mine = ++seq.current;
    try {
      let hs = listRef.current;
      if (fetchList || !hs) {
        hs = ticketHuddles(await api.huddles(slug, ticketId), ticketId);
        if (mine !== seq.current) return;
        listRef.current = hs;
        setList(hs);
      }
      const h = pickHuddle(hs, ticketId, pickRef.current);
      if (!h) {
        idRef.current = null;
        setHuddle(null);
        setMessages([]);
        setHasMore(false);
      } else {
        const r = await api.huddle(slug, h.id);
        if (mine !== seq.current) return;
        const switched = idRef.current !== h.id;
        idRef.current = h.id;
        setHuddle(r.huddle);
        setMessages((ms) => (switched ? r.messages : mergeMessages(ms, r.messages)));
        if (switched) setHasMore(r.hasMore);
      }
      setError(null);
    } catch (e) {
      if (mine === seq.current) setError((e as Error).message);
    } finally {
      if (mine === seq.current) setLoaded(true);
    }
  }, [slug, ticketId]);
  const reload = useCallback(() => load(true), [load]);

  useEffect(() => {
    idRef.current = null;
    listRef.current = null;
    setList([]);
    setHuddle(null);
    setMessages([]);
    setLoaded(false);
    reload();
  }, [reload]);

  // Another round picked: its feed replaces this one, and this one's live events stop reaching it.
  const first = useRef(true);
  useEffect(() => {
    if (first.current) return void (first.current = false);
    idRef.current = null;
    load(false);
  }, [huddleId]);

  useEffect(() => subscribe((e) => {
    if (e.type === "huddle.updated" && e.profile === slug && e.huddle.hostTicket === ticketId) {
      const known = listRef.current?.some((h) => h.id === e.huddle.id);
      if (listRef.current) {
        listRef.current = ticketHuddles(upsertHuddle(listRef.current, e.huddle), ticketId);
        setList(listRef.current);
      }
      if (e.huddle.id === idRef.current) setHuddle(e.huddle);
      // A new huddle on this ticket (started here, from the chat card or another window).
      else if (!known && e.huddle.status !== "closed") reload();
    } else if (e.type === "huddle.message" && e.profile === slug && e.huddleId === idRef.current) {
      setMessages((ms) => mergeMessages(ms, [e.message]));
    } else if (e.type === "huddle.activity" && e.profile === slug) {
      if (e.huddleId === idRef.current) setHuddle((h) => h && withActivity(h, e.handle, e.lastActivity, e.liveCostUsd, e.contextTokens));
      if (listRef.current?.some((h) => h.id === e.huddleId)) {
        listRef.current = listRef.current.map((h) => (h.id === e.huddleId ? withActivity(h, e.handle, e.lastActivity, e.liveCostUsd, e.contextTokens) : h));
        setList(listRef.current);
      }
    }
  }), [slug, ticketId, reload]);

  useEffect(() => onReconnect(() => void reload()), [reload]);

  const loadEarlier = useCallback(async () => {
    const id = idRef.current;
    const first = messages[0]?.seq;
    if (!id || first === undefined) return;
    const r = await api.huddle(slug, id, { before: first });
    if (idRef.current !== id) return;
    setMessages((ms) => mergeMessages(r.messages, ms));
    setHasMore(r.hasMore);
  }, [slug, messages]);

  // The live copy of the shown huddle is fresher than the list's.
  const latest = pickHuddle(list, ticketId);
  return { huddle, list, latest: latest && huddle && latest.id === huddle.id ? huddle : latest, messages, hasMore, loaded, error, reload, loadEarlier };
}

const ALL_HUDDLES = "ckanban-all-huddles";

/** The Huddles list is on screen: the board's earlier huddles load too (the first load has only the open ones). */
export function useAllHuddles(on: boolean, slug: string) {
  useEffect(() => {
    // After the board's own reset (its effects run first): the next tick.
    if (!on) return;
    const t = setTimeout(() => window.dispatchEvent(new Event(ALL_HUDDLES)), 0);
    return () => clearTimeout(t);
  }, [on, slug]);
}

/**
 * The board's huddles, kept live from huddle.updated events (counts, the running agents and the Team's Huddles list).
 * The first load has only the open ones; the closed ones load once the Huddles list asks (useAllHuddles).
 */
export function useBoardHuddles(slug: string | null): Huddle[] {
  const [list, setList] = useState<Huddle[]>([]);
  const all = useRef(false);
  const reload = useCallback(() => {
    if (!slug) return;
    api.boardHuddles(slug, !all.current).then((hs) => setList((cur) => {
      // Open only: closed ones already here (from events) stay.
      if (all.current) return hs;
      const ids = new Set(hs.map((h) => h.id));
      return [...hs, ...cur.filter((h) => !ids.has(h.id) && h.status === "closed")];
    })).catch(() => {});
  }, [slug]);
  useEffect(() => {
    all.current = false;
    setList([]);
    reload();
  }, [reload]);
  useEffect(() => {
    const onAll = () => {
      if (all.current) return;
      all.current = true;
      reload();
    };
    window.addEventListener(ALL_HUDDLES, onAll);
    return () => window.removeEventListener(ALL_HUDDLES, onAll);
  }, [reload]);
  useEffect(() => subscribe((e) => {
    if (e.type === "huddle.updated" && e.profile === slug) setList((hs) => upsertHuddle(hs, e.huddle));
    else if (e.type === "huddle.activity" && e.profile === slug) setList((hs) => hs.map((h) => (h.id === e.huddleId ? withActivity(h, e.handle, e.lastActivity, e.liveCostUsd, e.contextTokens) : h)));
  }), [slug]);
  useEffect(() => onReconnect(reload), [reload]);
  return list;
}

const KEEP_KEY = (id: string) => `ckanban.huddleKeep.${id}`;
const KEEP_EVENT = "ckanban-huddle-keep";

/** The idleSince the user pressed Keep open at for this huddle, or null. */
export function keptOpenAt(id: string): string | null {
  try {
    return localStorage.getItem(KEEP_KEY(id));
  } catch {
    return null;
  }
}

/** Keep open: the huddle stops asking "Finished?" (and counts as live again) until it has new activity. */
export function keepHuddleOpen(h: { id: string; idleSince?: string | null }) {
  try {
    localStorage.setItem(KEEP_KEY(h.id), h.idleSince ?? "");
  } catch {}
  window.dispatchEvent(new Event(KEEP_EVENT));
}

/** Re-renders when Keep open is pressed anywhere on the page, and every few minutes so a huddle can turn idle. */
export function useHuddleIdleTick(): number {
  const [n, setN] = useState(0);
  useEffect(() => {
    const bump = () => setN((v) => v + 1);
    window.addEventListener(KEEP_EVENT, bump);
    const timer = setInterval(bump, 5 * 60_000);
    return () => { window.removeEventListener(KEEP_EVENT, bump); clearInterval(timer); };
  }, []);
  return n;
}

/** Huddles counted as live: running, not idle-and-finished-looking. */
export function liveHuddleCount(hs: Huddle[], now = Date.now()): number {
  return hs.filter((h) => h.status === "live" && !huddleIdle(h, now, keptOpenAt(h.id))).length;
}
