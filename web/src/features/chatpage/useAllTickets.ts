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
  /** The same for any change: `as` draws the row. `save` may say how it stands once saved, until the list is read again. */
  change: (t: PageTicket, as: Drawn, save: () => Promise<boolean | Drawn>) => Promise<void>;
}
type Drawn = (t: PageTicket) => PageTicket;

/** Reads again once the first snooze of `tickets` is over: no event tells of that. */
export function useSnoozeEnd(tickets: readonly Pick<PageTicket, "snoozedUntil">[], read: () => void) {
  const first = Math.min(...tickets.map((t) => (t.snoozedUntil ? Date.parse(t.snoozedUntil) : Infinity)));
  const now = useRef(read);
  now.current = read;
  useEffect(() => {
    if (!isFinite(first)) return;
    let timer: ReturnType<typeof setTimeout>, gap = 1000;
    // Asked again, less and less often, when this device's clock is ahead of the board's. A far end: 24 days at a time.
    const wait = () => {
      timer = setTimeout(() => {
        if (Date.now() >= first) { now.current(); gap = Math.min(gap * 2, 60_000); }
        wait();
      }, Math.min(Math.max(first - Date.now(), 0) + gap, 2 ** 31 - 1));
    };
    wait();
    return () => clearTimeout(timer);
  }, [first]);
}

/** Every board's tickets as the page shows them: the list on the right, the phone's line and the numbers beside the teammates. */
export function useAllTickets(): AllTickets {
  const [got, setGot] = useState<{ tickets: PageTicket[] | null; error: string | null }>({ tickets: null, error: null });
  /** What was changed here, last thing for each ticket. A read that began before the board had saved it doesn't know yet. */
  const [mine, setMine] = useState<ReadonlyMap<string, Drawn>>(new Map());
  const saved = useRef(new Map<string, Drawn>());
  const load = useRef(() => {});
  /** Undo comes while a read is under way: what was drawn since stays. */
  const forget = (drawn: Iterable<[string, Drawn]>) => setMine((m) => {
    const next = new Map(m);
    for (const [k, as] of drawn) if (next.get(k) === as) next.delete(k);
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
          known.forEach(([k, as]) => { if (saved.current.get(k) === as) saved.current.delete(k); });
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
  const [actions] = useState(() => {
    const change: AllTickets["change"] = async (t, as, save) => {
      const key = keyOf(t);
      let drawn = as;
      saved.current.delete(key);
      setMine((m) => new Map(m).set(key, as));
      const done = await save();
      if (typeof done === "function") {
        drawn = done;
        setMine((m) => (m.get(key) === as ? new Map(m).set(key, done) : m));
      }
      if (done) saved.current.set(key, drawn);
      else forget([[key, drawn]]);
      load.current();
    };
    return {
      reload: () => load.current(),
      change,
      finish: (t: PageTicket, save: () => Promise<boolean>) => {
        const at = new Date().toISOString();
        return change(t, (x) => (x.state === "done" ? x : { ...x, state: "done", label: null, ask: null, answer: null, at }), save);
      },
    };
  });
  useSnoozeEnd(got.tickets ?? [], actions.reload);
  const tickets = !got.tickets || !mine.size ? got.tickets : got.tickets.map((t) => mine.get(keyOf(t))?.(t) ?? t);
  return { tickets, error: got.error, ...actions };
}
