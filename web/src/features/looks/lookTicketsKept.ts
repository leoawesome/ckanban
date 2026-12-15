// The look tickets this browser started (New look, Ask Claude to change it, Make a copy to change, Add what's new), so
// the Looks list shows "Claude is making it" on every board, not only on the board the ticket runs on. Kept in this
// browser's localStorage only, at most KEEP of them (the newest). The Looks list checks each one with one small
// request while it is open (LooksDialog.tsx) and drops it once its ticket is in Review or Done, is gone, or its new
// look is in the folder. Pure apart from `keptLookTickets` / `keepLookTicket` / `dropLookTickets`, so it is tested
// on its own (lookTicketsKept.test.ts).
import type { LookTicketKind } from "./lookTicket";

export const KEPT_KEY = "ckanban.lookTickets";
/** The most kept: a few look tickets at a time is plenty. */
export const KEEP = 10;

export interface KeptLookTicket {
  /** The board the ticket runs on, and its name as it was then. */
  board: string;
  boardName: string;
  /** The ticket's id and title. */
  id: string;
  title: string;
  /** The look's folder name, and what the ticket does to it. */
  look: string;
  kind: LookTicketKind;
  /** When it was started (ISO). */
  at: string;
}

const SLUG = /^[A-Za-z0-9_-]{1,64}$/;
const LOOK = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const KINDS = new Set<LookTicketKind>(["make", "change", "update"]);
const text = (v: unknown, n: number): string | null => (typeof v === "string" ? v.slice(0, n) : null);

/** The kept list from its stored text: anything that isn't a well-formed entry is left out, and at most KEEP. */
export function parseKept(raw: string | null): KeptLookTicket[] {
  let data: unknown;
  try { data = JSON.parse(raw ?? "[]"); } catch { return []; }
  if (!Array.isArray(data)) return [];
  const out: KeptLookTicket[] = [];
  for (const x of data) {
    if (!x || typeof x !== "object") continue;
    const e = x as Record<string, unknown>;
    if (typeof e.board !== "string" || !SLUG.test(e.board) || typeof e.id !== "string" || !SLUG.test(e.id)) continue;
    if (typeof e.look !== "string" || !LOOK.test(e.look) || !KINDS.has(e.kind as LookTicketKind)) continue;
    out.push({ board: e.board, boardName: text(e.boardName, 80) || e.board, id: e.id, title: text(e.title, 120) ?? "", look: e.look, kind: e.kind as LookTicketKind, at: text(e.at, 40) ?? "" });
    if (out.length >= KEEP) break;
  }
  return out;
}

/** The list with `e` first (replacing an entry for the same ticket), cut to KEEP. */
export function withKept(list: KeptLookTicket[], e: KeptLookTicket): KeptLookTicket[] {
  return [e, ...list.filter((x) => !(x.board === e.board && x.id === e.id))].slice(0, KEEP);
}

/** Why a kept ticket is dropped: its ticket finished (Review or Done) or is gone, or the look it makes is in the
 *  folder now. `ticket`: its status, null when the board said it is gone, undefined when not checked (kept). */
export function finished(e: KeptLookTicket, ticket: { status: string } | null | undefined, lookIds: ReadonlySet<string> | null): boolean {
  if (ticket === null) return true;
  if (ticket && (ticket.status === "review" || ticket.status === "done")) return true;
  return e.kind === "make" && !!lookIds?.has(e.look);
}

const storage = (): Storage | null => {
  try { return typeof localStorage === "undefined" ? null : localStorage; } catch { return null; }
};

export const keptLookTickets = (): KeptLookTicket[] => parseKept(storage()?.getItem(KEPT_KEY) ?? null);

export function keepLookTicket(e: KeptLookTicket): void {
  try { storage()?.setItem(KEPT_KEY, JSON.stringify(withKept(keptLookTickets(), e))); } catch { /* full or off: the list just won't show it elsewhere */ }
}

/** Drops the given tickets (by board and id) from the kept list. */
export function dropLookTickets(gone: { board: string; id: string }[]): void {
  if (!gone.length) return;
  const left = keptLookTickets().filter((x) => !gone.some((g) => g.board === x.board && g.id === x.id));
  try { storage()?.setItem(KEPT_KEY, JSON.stringify(left)); } catch { /* ignore */ }
}
