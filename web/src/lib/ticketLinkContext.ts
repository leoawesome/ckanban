import { createContext } from "react";

/** One ticket an id names, as `POST /api/tickets/lookup` answers it. */
export interface TicketHit {
  board: string;
  boardName: string;
  title: string;
  status?: string;
}

/** Lets text anywhere on the page turn ticket ids into links to their ticket (Markdown in Transcript.tsx, TicketText.tsx). */
export interface TicketLinks {
  /** Which of these ids are tickets, on any board. */
  find(ids: string[]): Promise<Map<string, TicketHit>>;
  /** What is already known of these ids, without asking (so a redrawn message shows its links at once). */
  known(ids: string[]): Map<string, TicketHit>;
  /** Opens the ticket, switching board when it lives on another one. */
  open(id: string, board: string): void;
  /** The board the page shows: ids from other boards carry their board's name. */
  board: string | null;
  /** The Chat page: "Cake menu (t_…)" shows as a link on the title, without the id (ticketChips.ts). */
  names?: boolean;
}

export const TicketLinkContext = createContext<TicketLinks | null>(null);

/** An id that wasn't found is asked about again after this long: a run may create that ticket any moment. */
const MISSING_TTL = 60_000;
/** Most ids one lookup request carries (the daemon reads no more). */
export const LOOKUP_CHUNK = 100;
/**
 * Most distinct ids one text links (the first ones; later ids stay plain text). A tool's output can list a whole
 * tickets folder (thousands of ids, and it grows with the board): without a cap that would be dozens of lookups and
 * thousands of links for one message.
 */
export const MAX_LINKED_IDS = 200;

/**
 * `find` and `known` with a memory: found ids stay found, missing ones are rechecked after a while. Calls made together
 * (every message of a chat asks when it is drawn) share one request: ids are collected until the current task ends.
 * The memory holds only ids the page showed, so it stays small.
 */
export function ticketFinder(lookup: (ids: string[]) => Promise<Record<string, TicketHit>>, now = () => Date.now()): Pick<TicketLinks, "find" | "known"> {
  const found = new Map<string, TicketHit>();
  const missing = new Map<string, number>();
  const asking = new Map<string, Promise<void>>();
  let batch: Set<string> | null = null;
  let batchDone: Promise<void> | null = null;
  const send = async (ids: string[]) => {
    for (let i = 0; i < ids.length; i += LOOKUP_CHUNK) {
      const chunk = ids.slice(i, i + LOOKUP_CHUNK);
      try {
        const hits = await lookup(chunk);
        for (const id of chunk) {
          const hit = Object.hasOwn(hits, id) ? hits[id] : undefined;
          if (hit) {
            found.set(id, hit);
            missing.delete(id);
          } else missing.set(id, now());
        }
      } catch {} // a failed request leaves its ids to ask again next time
    }
  };
  const known = (ids: string[]) => {
    const out = new Map<string, TicketHit>();
    for (const id of ids) {
      const hit = found.get(id);
      if (hit) out.set(id, hit);
    }
    return out;
  };
  const find = async (ids: string[]) => {
    const unique = [...new Set(ids)].slice(0, MAX_LINKED_IDS); // one text's ids, capped (MAX_LINKED_IDS)
    const ask = unique.filter((id) => !found.has(id) && !asking.has(id) && !(now() - (missing.get(id) ?? -Infinity) < MISSING_TTL));
    if (ask.length) {
      if (!batch) {
        const b = new Set<string>();
        batch = b;
        batchDone = Promise.resolve().then(() => {
          batch = null;
          const list = [...b];
          return send(list).finally(() => {
            for (const id of list) asking.delete(id);
          });
        });
      }
      for (const id of ask) {
        batch.add(id);
        asking.set(id, batchDone!);
      }
    }
    await Promise.all(unique.map((id) => asking.get(id)).filter((x) => !!x));
    return known(unique);
  };
  return { find, known };
}
