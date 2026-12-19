import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { api, onReconnect, subscribe, type BusEvent, type Huddle, type HuddleMessage } from "../../lib/api";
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

export type MeetingHistory = {
  state: "loading" | "ready" | "error";
  load: () => void;
};

export function useAllHuddles(on: boolean, load?: () => void) {
  useEffect(() => {
    if (on) load?.();
  }, [on, load]);
}

type Activity = Extract<BusEvent, { type: "huddle.activity" }>;
const applyActivity = (h: Huddle, e: Activity) =>
  withActivity(h, e.handle, e.lastActivity, e.liveCostUsd, e.contextTokens);

/** Load open meetings for counts, then include history once Squads asks for it. */
export function useBoardHuddles(slug: string | null) {
  const [huddles, setList] = useState<Huddle[]>([]);
  const [state, setState] = useState<MeetingHistory["state"]>("loading");
  const request = useRef<() => void>(() => {});
  const load = useCallback(() => request.current(), [slug]);

  // Reset before Team's effect can request history, including on a board switch.
  useLayoutEffect(() => {
    setList([]);
    setState("loading");
    if (!slug) return;
    let all = false;
    let loaded = false;
    // Keep only the latest event per meeting or seat while a snapshot is in flight.
    function changes() {
      return { updates: new Map<string, Huddle>(), activity: new Map<string, Map<string, Activity>>() };
    }
    let pending: ReturnType<typeof changes> | null = null;
    const reload = () => {
      const open = !all;
      const current = pending = changes();
      if (!open) setState("loading");
      api.boardHuddles(slug, open).then(rows => {
        if (pending !== current) return;
        pending = null;
        const next = new Map(rows.map(h => [h.id, h]));
        for (const [id, h] of current.updates) next.set(id, h);
        for (const [id, seats] of current.activity) {
          let h = next.get(id);
          if (!h) continue;
          for (const e of seats.values()) h = applyActivity(h, e);
          next.set(id, h);
        }
        const snapshot = [...next.values()];
        setList(prev => open
          ? [...snapshot, ...prev.filter(h => h.status === "closed" && !next.has(h.id))]
          : snapshot);
        if (!open) {
          loaded = true;
          setState("ready");
        }
      }).catch(() => {
        if (pending !== current) return;
        pending = null;
        if (!open) {
          loaded = false;
          setState("error");
        }
      });
    };
    request.current = () => {
      if (all && (loaded || pending)) return;
      all = true;
      reload();
    };
    const unsubscribe = subscribe(e => {
      if (e.type === "huddle.updated" && e.profile === slug) {
        pending?.updates.set(e.huddle.id, e.huddle);
        pending?.activity.delete(e.huddle.id);
        setList(hs => upsertHuddle(hs, e.huddle));
      } else if (e.type === "huddle.activity" && e.profile === slug) {
        if (pending) {
          const seats = pending.activity.get(e.huddleId) ?? new Map<string, Activity>();
          seats.set(e.handle, { ...seats.get(e.handle), ...e });
          pending.activity.set(e.huddleId, seats);
        }
        setList(hs => hs.map(h => h.id === e.huddleId ? applyActivity(h, e) : h));
      }
    });
    const disconnect = onReconnect(reload);
    reload();
    return () => {
      pending = null;
      request.current = () => {};
      unsubscribe();
      disconnect();
    };
  }, [slug]);
  return { huddles, history: { state, load } };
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
