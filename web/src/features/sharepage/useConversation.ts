import { useCallback, useEffect, useRef, useState } from "react";
import { api, onReconnect, subscribe, type SessionEntry } from "../../lib/api";
import { expired, handoff as handoffOf, saved, withHandoff, type Handoff } from "../../lib/liveReply";
import { useLoadAgain } from "../../hooks/useLoadAgain";
import { keepSame } from "../chat/chatMemo";

const REFRESH_MS = 700;
const EARLIER = 200;

/** One page of entries put after what is loaded: a page that starts later joins on, an unchanged one changes nothing. */
function withTail(prev: Loaded | null, got: Loaded): Loaded {
  if (!prev) return got;
  if (got.start <= prev.start) {
    const entries = keepSame(prev.entries, got.entries);
    return entries === prev.entries && got.start === prev.start ? prev : { entries, start: got.start };
  }
  const at = prev.entries.findIndex((e) => e.uuid === got.entries[0]?.uuid);
  if (at < 0) return got;
  const tail = prev.entries.slice(at);
  const fresh = keepSame(tail, got.entries);
  return fresh === tail ? prev : { entries: [...prev.entries.slice(0, at), ...fresh], start: prev.start };
}
interface Loaded { entries: SessionEntry[]; start: number }
const NONE: SessionEntry[] = [];

/**
 * A shared ticket's conversation to read: its newest page, older ones on request, the reply being written, and that
 * reply kept on screen until its saved copy is here (as in the board's chat, without anything that sends).
 */
export function useConversation(slug: string, id: string, running: boolean) {
  const [page, setPage] = useState<Loaded | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [live, setLive] = useState("");
  const [held, setHeld] = useState<Handoff[]>([]);
  const [earlier, setEarlier] = useState(false);
  const seq = useRef(0);
  const applied = useRef(0);
  const endedAt = useRef<number | null>(running ? null : Date.now());
  const entries = page?.entries ?? NONE;
  const now = useRef({ entries, live });
  now.current = { entries, live };

  const load = useCallback(async () => {
    const n = ++seq.current;
    try {
      const got = await api.conversation(slug, id);
      if (n < applied.current) return;
      applied.current = n;
      setError(null);
      setPage((p) => withTail(p, { entries: got.entries, start: got.start }));
    } catch (e) {
      setError((e as Error).message);
    }
  }, [slug, id]);
  const again = useLoadAgain(error, load);
  useEffect(() => { void load(); return onReconnect(() => void load()); }, [load]);

  const hold = useCallback((text: string) => {
    if (text) setHeld((hs) => withHandoff(hs, handoffOf(text, now.current.entries.length)));
    setLive("");
    void load();
  }, [load]);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    const off = subscribe((e) => {
      if (e.type === "draft" && e.profile === slug && e.id === id) return e.text ? setLive(e.text) : hold(e.final || now.current.live);
      if ((e.type !== "session.updated" && e.type !== "activity") || e.profile !== slug || e.id !== id || timer.current) return;
      timer.current = setTimeout(() => { timer.current = null; void load(); }, REFRESH_MS);
    });
    return () => { off(); if (timer.current) clearTimeout(timer.current); timer.current = null; };
  }, [slug, id, load, hold]);
  const first = useRef(true);
  useEffect(() => {
    if (first.current) { first.current = false; return; }
    endedAt.current = running ? null : Date.now();
    if (!running) hold(now.current.live);
  }, [running, hold]);

  const waiting = held.filter((h) => !saved(entries, h) && !expired(h, Date.now(), endedAt.current));
  useEffect(() => {
    if (!held.length) return;
    if (!waiting.length) return setHeld([]);
    const t = setTimeout(() => setHeld((hs) => [...hs]), 1000);
    return () => clearTimeout(t);
  });

  const loadEarlier = async () => {
    if (!page || earlier) return;
    setEarlier(true);
    try {
      const got = await api.conversation(slug, id, page.start, EARLIER);
      setPage((p) => (p && p.start === page.start ? { entries: [...got.entries, ...p.entries], start: got.start } : p));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setEarlier(false);
    }
  };
  return { page, entries, error, again, live, waiting, earlier, loadEarlier };
}
