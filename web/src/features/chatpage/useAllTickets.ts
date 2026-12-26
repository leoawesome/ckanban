import { useEffect, useRef, useState } from "react";
import { api, onReconnect, subscribe, type PageTicket } from "../../lib/api";

/** The server walks every board for this list: at most one read at a time, and one every GAP_MS. */
const GAP_MS = 2000;
/** Catches what no event tells: a main ticket whose task changed, and midnight. */
const SAFETY_MS = 60_000;

const midnight = () => { const d = new Date(); d.setHours(0, 0, 0, 0); return d.toISOString(); };

/** Two boards can have a ticket with the same id. */
export const keyOf = (t: Pick<PageTicket, "board" | "id">) => `${t.board}/${t.id}`;

export interface AllTickets {
  /** Null until the first read. */
  tickets: PageTicket[] | null;
  /** The last read failed (`tickets`: what the one before it said). */
  error: string | null;
  reload: () => void;
  /** Shows the ticket as done at once, while `save` tells the board; when that fails the row is as it was. */
  finish: (t: PageTicket, save: () => Promise<boolean>) => Promise<void>;
}

/** Every board's tickets as the page shows them: the list on the right, the phone's line and the numbers beside the teammates. */
export function useAllTickets(): AllTickets {
  const [got, setGot] = useState<{ tickets: PageTicket[] | null; error: string | null }>({ tickets: null, error: null });
  /** Marked done here, since when. A read that began before the board had saved it doesn't know yet. */
  const [finished, setFinished] = useState<ReadonlyMap<string, string>>(new Map());
  const saved = useRef(new Set<string>());
  const load = useRef(() => {});
  const forget = (keys: Iterable<string>) => setFinished((m) => {
    const next = new Map(m);
    for (const k of keys) next.delete(k);
    return next.size === m.size ? m : next;
  });
  useEffect(() => {
    let gone = false, busy = false, again = false, last = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const read = () => {
      if (timer) clearTimeout(timer);
      timer = null;
      if (busy) { again = true; return; }
      busy = true;
      again = false;
      last = Date.now();
      const known = [...saved.current];
      api.pageTickets(midnight())
        .then((r) => {
          if (gone) return;
          setGot({ tickets: r.tickets, error: null });
          known.forEach((k) => saved.current.delete(k));
          forget(known);
        })
        .catch((e: Error) => { if (!gone) setGot((g) => ({ ...g, error: e.message || "The tickets can’t be read." })); })
        .finally(() => { busy = false; if (again && !gone) soon(); });
    };
    const soon = () => { timer ??= setTimeout(read, Math.max(250, last + GAP_MS - Date.now())); };
    load.current = read;
    read();
    const off = [subscribe((e) => { if (e.type === "ticket.updated" || e.type === "ticket.deleted") soon(); }), onReconnect(read)];
    const safety = setInterval(() => { if (document.visibilityState === "visible") soon(); }, SAFETY_MS);
    return () => { gone = true; off.forEach((f) => f()); clearInterval(safety); if (timer) clearTimeout(timer); };
  }, []);
  const [actions] = useState(() => ({
    reload: () => load.current(),
    finish: async (t: PageTicket, save: () => Promise<boolean>) => {
      const key = keyOf(t);
      saved.current.delete(key);
      setFinished((m) => new Map(m).set(key, new Date().toISOString()));
      if (await save()) saved.current.add(key);
      else forget([key]);
      load.current();
    },
  }));
  const tickets = !got.tickets || !finished.size ? got.tickets
    : got.tickets.map((t) => { const at = finished.get(keyOf(t)); return at && t.state !== "done" ? { ...t, state: "done" as const, label: null, ask: null, answer: null, at } : t; });
  return { tickets, error: got.error, ...actions };
}
