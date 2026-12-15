// The newest shipped tickets for a look's snapshot (`done.recent`): the server's first Done page. The board page alone
// can't tell them, as it holds only stray finished tickets while its Done column is folded (board/donePaging.ts).
import { useEffect, useMemo, useRef, useState } from "react";
import type { Ticket } from "../../lib/api";
import { heldDoneColumn } from "../board/donePaging";
import { LIMITS } from "./kit";

/** After a failed ask, the next try (a change of Done asks sooner). */
const RETRY_MS = 15_000;

/**
 * Asked when a look runs (`on`) and again when Done changes: its count, a held ticket entering, leaving or moving in
 * it, or one of this page's tickets now held in another column. One small request at a time; changes that come while it
 * is out make one more after it. Null until the first answer; a failed ask keeps the last one.
 */
export function useNewestDone(on: boolean, tickets: Ticket[], doneUnloaded: number, get?: (offset: number, limit: number) => Promise<{ tickets: Ticket[] }>): Ticket[] | null {
  const [page, setPage] = useState<Ticket[] | null>(null);
  const [turn, setTurn] = useState(0);
  const key = useMemo(() => {
    if (!on) return "";
    const ids = new Set(page?.map((t) => t.id));
    // With its updatedAt: the board shows a move before the server saved it, and the save may come after the answer.
    const left = tickets.filter((t) => t.status !== "done" && ids.has(t.id)).map((t) => `${t.id}@${t.updatedAt}`);
    return `${doneUnloaded} ${heldDoneColumn(tickets).map((t) => t.id).join()} ${left.join()}`;
  }, [on, tickets, doneUnloaded, page]);
  const asked = useRef<string | null>(null);
  const busy = useRef(false);
  const live = useRef(true);
  const retry = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    live.current = true;
    return () => { live.current = false; clearTimeout(retry.current); };
  }, []);
  useEffect(() => {
    if (!on) { asked.current = null; return; }
    if (!get || busy.current || asked.current === key) return;
    clearTimeout(retry.current);
    busy.current = true;
    asked.current = key;
    get(0, LIMITS.recent).then((r) => {
      if (live.current) setPage(r.tickets);
    }).catch(() => {
      if (live.current) retry.current = setTimeout(() => { asked.current = null; setTurn((n) => n + 1); }, RETRY_MS);
    }).finally(() => {
      busy.current = false;
      if (live.current) setTurn((n) => n + 1);
    });
  }, [on, key, turn]);
  return page;
}
