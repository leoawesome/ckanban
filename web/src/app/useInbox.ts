import { useCallback, useEffect, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import { api, type InboxItem, type Ticket } from "../lib/api";
import { INBOX_SAFETY_MS, INBOX_GAP_MS } from "./appState";

/** The Inbox list: loading it, snoozed items and the throttled refresh on live updates (moved from App.tsx). */
export function useInbox({ inboxTimer, setInbox, setInboxLoaded }: {
  inboxTimer: MutableRefObject<ReturnType<typeof setTimeout> | null>;
  setInbox: Dispatch<SetStateAction<InboxItem[]>>;
  setInboxLoaded: Dispatch<SetStateAction<boolean>>;
}) {
  const [snoozed, setSnoozed] = useState<InboxItem[]>([]);
  const [inboxState, setState] = useState<"loading" | "ready" | "failed" | "retrying">("loading");
  const latest = useRef(0);
  const pending = useRef(false);
  const retryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Direct reloads after actions and reconnects supersede any older snapshot.
  // Keep quiet's single delayed retry for these loads, with feedback in the list.
  const request = useCallback(async function request(autoRetry: boolean) {
    if (retryTimer.current) clearTimeout(retryTimer.current);
    if (inboxTimer.current) clearTimeout(inboxTimer.current);
    inboxTimer.current = null;
    const id = ++latest.current;
    pending.current = true;
    setState(state => state === "failed" ? "retrying" : state);
    try {
      const list = await api.inbox();
      if (latest.current !== id) return;
      setInbox(list.filter(i => !i.snoozedUntil));
      setSnoozed(list.filter(i => i.snoozedUntil));
      setInboxLoaded(true);
      setState("ready");
    } catch {
      if (latest.current !== id) return;
      setState("failed");
      if (autoRetry) retryTimer.current = setTimeout(() => void request(false), 3000);
    } finally {
      if (latest.current === id) pending.current = false;
    }
  }, [inboxTimer, setInbox, setInboxLoaded]);
  const loadInbox = useCallback(() => { void request(true); }, [request]);
  const retryInbox = useCallback(() => {
    if (!pending.current) void request(false);
  }, [request]);
  useEffect(() => () => {
    latest.current++;
    if (retryTimer.current) clearTimeout(retryTimer.current);
    if (inboxTimer.current) clearTimeout(inboxTimer.current);
    inboxTimer.current = null;
  }, [inboxTimer]);
  // Live updates refresh the Inbox, but at most one request at a time and one every INBOX_GAP_MS: the Inbox looks at
  // every ticket on every board, and with several runs going, ticket updates arrive many times a second (each one
  // used to reload it, which kept the daemon busy and the whole board slow).
  // What the Inbox shows of each ticket in it (title, attention, snooze), from the last ticket event: an event that
  // leaves this the same, for a ticket in the Inbox or not, doesn't reload it. Holds only tickets in the Inbox.
  const inboxShown = useRef(new Map<string, string>());
  const inboxLists = useRef<{ inbox: InboxItem[]; snoozed: InboxItem[] }>({ inbox: [], snoozed: [] });
  const inboxHas = useCallback((profile: string, id: string) => inboxShown.current.has(`${profile}/${id}`)
    || [...inboxLists.current.inbox, ...inboxLists.current.snoozed].some((i) => i.profile === profile && i.id === id), []);
  const inboxMayChange = useCallback((profile: string, t: Ticket) => {
    const key = `${profile}/${t.id}`;
    const shows = t.attention || t.snoozed ? JSON.stringify([t.title, t.attention ?? null, t.snoozed ?? null]) : "";
    const was = inboxShown.current.get(key);
    if (shows) inboxShown.current.set(key, shows);
    else inboxShown.current.delete(key);
    if (was !== undefined) return was !== shows;
    // First event for it: it changes the Inbox if it is in it now or joins it.
    return !!shows || inboxHas(profile, t.id);
  }, [inboxHas]);
  const inboxBusy = useRef(false);
  const inboxAgain = useRef(false);
  const inboxLast = useRef(0);
  const refreshInboxSoon = useCallback(() => {
    if (inboxBusy.current) {
      inboxAgain.current = true;
      return;
    }
    if (inboxTimer.current) return;
    const wait = Math.max(400, inboxLast.current + INBOX_GAP_MS - Date.now());
    inboxTimer.current = setTimeout(() => {
      inboxTimer.current = null;
      inboxBusy.current = true;
      inboxAgain.current = false;
      inboxLast.current = Date.now();
      const done = () => {
        inboxBusy.current = false;
        if (inboxAgain.current) refreshInboxSoon();
      };
      void request(false).finally(done);
    }, wait);
  }, [inboxTimer, request]);

  // Live updates reload the Inbox only when a ticket's own attention changes; a main ticket's comes from its tasks, which
  // an event may not carry. A slow reload while the page is shown (and on coming back to it) catches what they miss.
  useEffect(() => {
    const visible = () => document.visibilityState === "visible";
    const timer = setInterval(() => { if (visible()) refreshInboxSoon(); }, INBOX_SAFETY_MS);
    const back = () => { if (visible()) refreshInboxSoon(); };
    document.addEventListener("visibilitychange", back);
    return () => { clearInterval(timer); document.removeEventListener("visibilitychange", back); };
  }, [refreshInboxSoon]);
  return { inboxState, retryInbox, inboxHas, inboxLists, inboxMayChange, loadInbox, refreshInboxSoon, setSnoozed, snoozed };
}
