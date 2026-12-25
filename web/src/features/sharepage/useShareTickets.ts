import { useCallback, useEffect, useState } from "react";
import { onReconnect, subscribe } from "../../lib/api";
import { useLoadAgain } from "../../hooks/useLoadAgain";
import type { SharedTicket, ShareClient } from "./api";

/** Pages of 100 that are read for the Tasks list; a feature with more shows its first thousand. */
const PAGES = 10;

/**
 * The shared ticket and its tasks. The first page (the ticket is its first row) shows at once, the others join as they
 * come; after that the board's events keep them current.
 */
export function useShareTickets(client: ShareClient, slug: string, id: string) {
  const [all, setAll] = useState<ReadonlyMap<string, SharedTicket>>(() => new Map());
  const [error, setError] = useState<string | null>(null);
  const put = useCallback((got: SharedTicket[]) => setAll((m) => { const next = new Map(m); for (const t of got) next.set(t.id, t); return next; }), []);
  const load = useCallback(async () => {
    try {
      let after: string | null = null;
      for (let i = 0; i < PAGES; i++) {
        const p: { tickets: SharedTicket[]; after: string | null } = await client.tickets(after);
        put(p.tickets);
        setError(null);
        if (!p.after) break;
        after = p.after;
      }
    } catch (e) { setError((e as Error).message); }
  }, [client, put]);
  const reload = useLoadAgain(error, () => void load());
  useEffect(() => {
    void load();
    const off = [
      onReconnect(() => void load()),
      subscribe((e) => {
        if (e.type === "ticket.updated" && e.profile === slug) put([e.ticket as SharedTicket]);
        else if (e.type === "ticket.deleted" && e.profile === slug) setAll((m) => { const next = new Map(m); next.delete(e.id); return next; });
      }),
    ];
    return () => off.forEach((f) => f());
  }, [load, put, slug]);
  return { ticket: all.get(id) ?? null, tasks: [...all.values()].filter((t) => t.id !== id), error, reload };
}
