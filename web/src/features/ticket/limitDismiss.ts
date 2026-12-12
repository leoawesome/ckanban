// The ✕ on the drawer's limit banner: it hides the banner for that ticket and that limit hit, also after a reload.
// A new limit hit (another `limit.at`) shows it again. Kept in local storage as one small list, newest first.

const KEY = "ckanban.limitDismissed";
/** Only the newest few are kept: an old hit is long over (a later turn clears the pause on the server). */
const KEEP = 50;

/** The limit fields that tell one limit hit from the next (kept free of api.ts so tests can import it). */
type LimitTicket = { id: string; outcome: string | null; error?: string | null; limit?: { at?: string; resetAt?: string } | null };

/** "b/t_1|2026-12-12T06:49:00.000Z": the ticket and the moment its limit was hit (its reset time, else its words, when
 *  the board has already dropped the wait). */
export function limitDismissKey(slug: string, t: LimitTicket): string {
  const hit = t.limit?.at ?? t.limit?.resetAt ?? t.error ?? "limit";
  return `${slug}/${t.id}|${hit}`;
}

type Store = Pick<Storage, "getItem" | "setItem">;

function read(store: Store): string[] {
  try {
    const v: unknown = JSON.parse(store.getItem(KEY) ?? "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export function isLimitDismissed(key: string, store: Store = localStorage): boolean {
  return read(store).includes(key);
}

export function dismissLimit(key: string, store: Store = localStorage): void {
  try {
    store.setItem(KEY, JSON.stringify([key, ...read(store).filter((k) => k !== key)].slice(0, KEEP)));
  } catch {}
}
