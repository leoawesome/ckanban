import { useCallback, useEffect, useMemo, useState } from "react";
import { tapFailed } from "../../components/tapFailed";
import { toast } from "../../components/toast";
import { api, onReconnect, subscribe, type ShareMessage, type ShareMessagePage, type ShareVia } from "../../lib/api";
import { putWaiting } from "./store";

/** Undo takes a Send back for this long (contracts/api.md: `goAt`). */
export const UNDO_MS = 10_000;

/** Messages an answer brought, for a chat that shows them: the board's event says the same a moment later. */
const heard = new Set<(slug: string, ticketId: string, messages: ShareMessage[]) => void>();
function tell(slug: string, ticketId: string, messages: ShareMessage[]) {
  putWaiting(slug, ticketId, messages);
  for (const f of [...heard]) f(slug, ticketId, messages);
}

/** Send, Undo and Skip for people's messages, the same from the chat, the card and the banner. */
export function useShareActions(slug: string, ticketId: string, ai: string) {
  const [busy, setBusy] = useState(false);
  const run = useCallback(async (what: string, ask: () => Promise<{ messages: ShareMessage[] }>): Promise<ShareMessage[] | null> => {
    setBusy(true);
    try {
      const { messages } = await ask();
      tell(slug, ticketId, messages);
      return messages;
    } catch (e) {
      tapFailed(e, what);
      return null;
    } finally {
      setBusy(false);
    }
  }, [slug, ticketId]);
  const undo = useCallback((id: string) => run("take it back", () => api.answerShareMessage(slug, ticketId, id, "undo")), [run, slug, ticketId]);
  const send = useCallback(async (messages: readonly ShareMessage[], via: ShareVia, text?: string) => {
    const sent = await run("send it", () => api.sendShareMessages(slug, ticketId, {
      items: messages.map((m) => ({ id: m.id, version: m.version })), via, ...(text === undefined ? {} : { text }),
    }));
    if (sent?.length) toast(`Sent to ${ai}`, { tone: "ok", ms: UNDO_MS, same: `share-sent ${ticketId}`, action: { label: "Undo", run: () => void undo(sent[0].id) } });
    return !!sent;
  }, [run, undo, slug, ticketId, ai]);
  const skip = useCallback((id: string) => run("skip it", () => api.answerShareMessage(slug, ticketId, id, "skip")), [run, slug, ticketId]);
  return useMemo(() => ({ busy, send, undo, skip }), [busy, send, undo, skip]);
}
export type ShareActions = ReturnType<typeof useShareActions>;

const byTime = (a: ShareMessage, b: ShareMessage) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id);
/** The newer of two copies of each message wins; the list stays oldest first. */
export function mergeMessages(have: readonly ShareMessage[], got: readonly ShareMessage[]): ShareMessage[] {
  const all = new Map(have.map((m) => [m.id, m]));
  for (const m of got) if ((all.get(m.id)?.version ?? -1) <= m.version) all.set(m.id, m);
  return [...all.values()].sort(byTime);
}

export interface MessageList {
  messages: ShareMessage[];
  /** Loads the page before; null when nothing older is left, or while one loads. */
  older: (() => void) | null;
  /** The newest page came. */
  loaded: boolean;
}

interface Kept { key: string | null; messages: ShareMessage[]; before: string | null; loaded: boolean }
const NONE: Kept = { key: null, messages: [], before: null, loaded: false };

/**
 * The messages of a shared ticket, a page at a time, newest first, kept in step with the board. `page` reads one;
 * `mine`: whether an event's message belongs to this list. key null: nothing is shared here, nothing is asked.
 */
export function useMessageList(key: string | null, page: (before?: string | null) => Promise<ShareMessagePage>, mine: (e: { profile?: string; ticketId?: string }) => boolean) {
  const [list, setList] = useState<Kept>(NONE);
  const [loading, setLoading] = useState(false);
  const add = useCallback((got: ShareMessage[]) => setList((l) => (l.key === key ? { ...l, messages: mergeMessages(l.messages, got) } : l)), [key]);
  useEffect(() => {
    setList({ ...NONE, key });
    setLoading(false);
    if (!key) return;
    let on = true;
    // After a lost connection the newest page is read again; the place where older ones go on stays.
    const load = () => page().then((p) => on && setList((l) => (l.key !== key ? l
      : { ...l, messages: mergeMessages(l.messages, p.messages), before: l.loaded ? l.before : p.before, loaded: true })), () => {});
    void load();
    const off = [
      onReconnect(() => void load()),
      subscribe((e) => { if (e.type === "share.message" && mine(e)) add([e.message]); }),
    ];
    const direct = (profile: string, ticketId: string, got: ShareMessage[]) => { if (mine({ profile, ticketId })) add(got); };
    heard.add(direct);
    return () => { on = false; off.forEach((f) => f()); heard.delete(direct); };
  }, [key]);
  const older = useCallback(() => {
    if (!list.before) return;
    setLoading(true);
    page(list.before).then((p) => setList((l) => (l.key === key ? { ...l, messages: mergeMessages(l.messages, p.messages), before: p.before } : l)), () => {})
      .finally(() => setLoading(false));
  }, [key, list.before]);
  return useMemo(() => ({
    messages: list.key === key ? list.messages : [], older: list.key === key && list.before && !loading ? older : null, loaded: list.key === key && list.loaded, add,
  }), [key, list, loading, older, add]);
}
