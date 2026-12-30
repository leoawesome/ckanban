// One teammate's chat as the Chat page shows it: its newest entries, older ones on demand, and every named ticket as it is now.
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { api, onReconnect, subscribe, type ChatEntry, type PageChatView, type PageTicket } from "../../lib/api";

import { keyOf, useSnoozeEnd } from "./useAllTickets";

/** Live updates come several at once: one read for all of them. */
const GAP_MS = 500;

export interface PageChatData {
  /** Null until the first read. */
  view: PageChatView | null;
  /** The newest entries couldn't be read. */
  failed: boolean;
  older: "idle" | "loading" | "failed";
  reload: () => Promise<PageChatView | null>;
  /** The reads of the newest entries by number: the last one begun, and the newest one whose answer is on screen. */
  reads: { readonly current: { readonly begun: number; readonly applied: number } };
  loadOlder: () => void;
}

/** Entries that didn't change keep the objects on screen, so their rows aren't drawn again. */
export function mergeNewest(prev: PageChatView | null, r: PageChatView): PageChatView {
  if (!prev || prev.bot !== r.bot || prev.home !== r.home) return r;
  const at = r.entries.length ? prev.entries.findIndex((e) => e.uuid === r.entries[0].uuid) : -1;
  // More came than one read holds: what was above would leave a hole, so it is read again on the way up.
  if (at < 0) return { ...r, entries: r.entries.map((e) => prev.entries.find((p) => same(p, e)) ?? e) };
  const known = new Map(prev.entries.map((e) => [e.uuid, e]));
  const entries = r.entries.map((e) => { const p = known.get(e.uuid); return p && same(p, e) ? p : e; });
  // An undone fresh start leaves the older entries too, and only the newest one can still be undone.
  const kept = prev.entries.slice(0, at).flatMap((e): ChatEntry[] => (e.kind !== "fresh" ? [e] : !r.line || e.at > r.line.at ? [] : e.undo ? [{ ...e, undo: false }] : [e]));
  return { ...r, entries: [...kept, ...entries], older: prev.older, tickets: { ...prev.tickets, ...r.tickets } };
}
const same = (a: ChatEntry, b: ChatEntry) => a.uuid === b.uuid && JSON.stringify(a) === JSON.stringify(b);

/** `from`: the page that ends with a search's hit (its `before`); null: the newest, kept up to date. */
export function usePageChat(bot: string, home: string | null, from: string | null = null): PageChatData {
  const [view, setView] = useState<PageChatView | null>(null);
  const [failed, setFailed] = useState(false);
  const [older, setOlder] = useState<PageChatData["older"]>("idle");
  const now = useRef<PageChatView | null>(null);
  const put = useCallback((v: PageChatView | null) => { now.current = v; setView(v); }, []);
  /** On a weak signal reads overtake each other: an answer counts unless a newer read is on screen already.
   *  `told`, `active`: the last read begun when a live event said how the chat is, or what it does now. */
  const reads = useRef({ begun: 0, applied: 0, failed: 0, told: 0, active: 0 });
  /** Another chat or an unmount drops every read on its way. */
  const place = useRef(0);
  const olderBusy = useRef(false);
  /** The pages above the newest one, by the `before` they were asked with, for a ticket whose state changes there. */
  const pages = useRef<{ before: string; tickets: Set<string> }[]>([]);

  const reload = useCallback(async () => {
    const all = reads.current, n = ++all.begun, here = place.current;
    try {
      const r = await api.pageChat(bot, from ?? undefined);
      if (here !== place.current || n < all.applied) return null;
      all.applied = n;
      if (n > all.failed) setFailed(false);
      // Older than what a live event said meanwhile: that stays, or "Thinking" and Stop came back after the end.
      const shown = now.current?.chat;
      const chat = shown && n <= all.told ? shown : shown && r.chat && n <= all.active ? { ...r.chat, activity: shown.activity } : r.chat;
      const next = mergeNewest(now.current, { ...r, chat });
      // The entries above were left out: what is asked for next stands above the new ones.
      if (next.older === r.older) pages.current = [];
      put(next);
      return { ...r, chat };
    } catch {
      if (here === place.current && n === all.begun) { all.failed = n; setFailed(true); }
      return null;
    }
  }, [bot, from, put]);

  useLayoutEffect(() => {
    put(null);
    setFailed(false);
    setOlder("idle");
    pages.current = [];
    olderBusy.current = false;
    void reload();
    return () => { place.current++; };
  }, [reload, home, put]);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const stale = new Set<string>();
    const later = () => {
      timer ??= setTimeout(async () => {
        timer = null;
        const asked = [...stale];
        stale.clear();
        const r = await reload();
        if (!r) return;
        // Tickets named only further up: each page that names one is asked again for its tickets alone.
        const left = new Set(asked.filter((k) => !r.tickets[k]));
        for (const p of pages.current.filter((x) => [...left].some((k) => x.tickets.has(k)))) {
          const page = await api.pageChat(bot, p.before).catch(() => null);
          const v = now.current;
          if (page && v && v.bot === bot) put({ ...v, tickets: { ...v.tickets, ...page.tickets } });
        }
      }, GAP_MS);
    };
    due.current = (keys) => { keys.forEach((k) => stale.add(k)); later(); };
    const off = [onReconnect(() => void reload()), subscribe((e) => {
      if (e.type === "ticket.updated" || e.type === "ticket.deleted") {
        const k = `${e.profile}/${e.type === "ticket.updated" ? e.ticket.id : e.id}`;
        if (!now.current?.tickets[k]) return;
        stale.add(k);
        later();
      } else if (from !== null) return;
      else if (e.type === "chatpage.updated" && e.bot === bot) later();
      else if (e.type === "trip.activity") {
        const v = now.current;
        if (v?.trips?.some((t) => t.chat === e.id && t.board === e.profile)) put({ ...v, trips: v.trips.map((t) => (t.chat === e.id && t.board === e.profile ? { ...t, activity: e.activity } : t)) });
      }
      // Whose turn it is at a browser one of them waits for.
      else if (e.type === "devices.updated") { if (now.current?.trips?.some((t) => t.state === "away")) later(); }
      else if ((e.type === "chat.updated" || e.type === "chat.activity") && e.profile === home && e.id === `home${bot}`) {
        // Whether it answers, and what it does now, show at once; what it said is read again.
        const v = now.current;
        if (v && e.type === "chat.updated" && e.chat) { reads.current.told = reads.current.begun; put({ ...v, chat: e.chat }); }
        else if (v?.chat && e.type === "chat.activity") { reads.current.active = reads.current.begun; put({ ...v, chat: { ...v.chat, activity: e.activity } }); }
        if (e.type === "chat.updated") later();
      }
    })];
    return () => { off.forEach((f) => f()); if (timer) clearTimeout(timer); };
  }, [bot, home, from, reload, put]);

  // A snooze that runs out: the row says again what its ticket needs.
  const due = useRef((_: string[]) => {});
  useSnoozeEnd(Object.values(view?.tickets ?? {}), () => due.current(Object.values(now.current?.tickets ?? {}).filter((t) => t.snoozedUntil && Date.parse(t.snoozedUntil) <= Date.now()).map(keyOf)));

  const loadOlder = useCallback(() => {
    const before = now.current?.older;
    if (!before || olderBusy.current) return;
    olderBusy.current = true;
    setOlder("loading");
    api.pageChat(bot, before).then((r) => {
      const v = now.current;
      if (!v || v.bot !== bot || v.older !== before) return;
      pages.current.push({ before, tickets: new Set(Object.keys(r.tickets)) });
      const known = new Set(v.entries.map((e) => e.uuid));
      put({ ...v, entries: [...r.entries.filter((e) => !known.has(e.uuid)), ...v.entries], older: r.older, tickets: { ...r.tickets, ...v.tickets } });
      setOlder("idle");
    }, () => setOlder("failed")).finally(() => { olderBusy.current = false; });
  }, [bot, put]);

  return { view, failed, older, reload, reads, loadOlder };
}

export { keyOf as ticketKey };
