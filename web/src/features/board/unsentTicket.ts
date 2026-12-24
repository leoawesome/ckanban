import type { Status, TicketMode } from "../../lib/api";
import { browserStore, forget, loadSaved, MAX_AGE, NEW_TICKET_PREFIX, save } from "../../lib/drafts";
import { isStandalone } from "../helper/push";
import { cleanDraft, tabId, type Lost } from "./shareIn";

/*
 * A new ticket the user saved and the board hasn't confirmed: kept in localStorage from just before the request until the
 * answer (or a clear refusal, or Discard), with the id the board takes once (tickets/sent_ids.rs). One entry a ticket,
 * so tabs never overwrite each other's. useUnsentTicket.ts asks the board about them when the page opens.
 */

/** Everything the form needs to come back. */
export interface TicketForm { title: string; body: string; files: string; outside: boolean; mode: TicketMode; teammate: string | null; model: string; effort: string }
export interface Unsent {
  /** The request's id, the same for every try. */
  id: string; profile: string;
  form: TicketForm; lost?: Lost;
  /** The form as it was sent (`wordsOf`) and its column; "" once tries differed, so nobody can tell which one went in. */
  sent: string; status: Status;
  /** First sent, last sent (ms). */
  since: number; at: number;
  /** A try is on its way. */
  busy: boolean;
  /** The page that sent it: gone, its tab, the installed app (one window). */
  left: boolean; tab: string | null; app: boolean;
}

/** A save gives up after this long. */
export const SAVE_LIMIT_MS = 30_000;
/** Another tab may still show the form of a save that failed; its page tells when it goes, unless the browser crashed. */
const OTHER_TAB_MS = 60 * 60 * 1000;

export const SAFE = "This may not have been saved. Try again is safe: it won't be made twice.";
export const ALREADY = "This ticket was already made. Your last changes may not be in it.";
export const GONE = "This ticket was made, but it isn't on this board any more: it was deleted or moved. Save again to make a new one.";
/** The board forgets an id after a week, and the promise goes with it. */
export const TOO_OLD = "This may have been saved a week ago. Check the board before you save it again.";

/** The board had made the ticket from an earlier try, and the form says something else now. */
export class AlreadyMade extends Error {
  settled = true as const;
  constructor(public ticket: string) { super(ALREADY); }
}

const keyOf = (u: Pick<Unsent, "profile" | "id">) => `${NEW_TICKET_PREFIX}${u.profile}|${u.id}`;
export const wordsOf = ({ outside: _, ...form }: TicketForm) => JSON.stringify(form);
/** The form holds something the sent one didn't. */
export const changed = (u: Unsent) => u.sent !== wordsOf(u.form);
export const expired = (u: Unsent) => Date.now() - u.since >= MAX_AGE;

export const here = () => ({ left: false, tab: tabId(), app: isStandalone() });
// Its age counts from the first try, as on the board.
export const putUnsent = (u: Unsent) => save(browserStore(), keyOf(u), u, u.since);
export const dropUnsent = (u: Pick<Unsent, "profile" | "id">) => forget(browserStore(), keyOf(u));
export const isUnsent = (u: Pick<Unsent, "profile" | "id">) => !!loadSaved(browserStore(), keyOf(u));

/** Those still open, oldest first (a handful at most: each goes with its answer, or after a week). */
export function unsentTickets(): Unsent[] {
  const store = browserStore();
  const out: Unsent[] = [];
  for (let i = 0; store && i < store.length; i++) {
    const key = store.key(i);
    if (!key?.startsWith(NEW_TICKET_PREFIX)) continue;
    const u = loadSaved<Unsent>(store, key);
    if (u && typeof u.id === "string" && typeof u.profile === "string" && [u.form?.title, u.form?.body, u.form?.files].every((v) => typeof v === "string") && !expired(u)) out.push(u);
  }
  return out.sort((a, b) => a.since - b.since);
}

/** How long until this page may offer it: at once when its own page is gone, else once that page's try is over. */
export function dueIn(u: Unsent): number {
  if (u.left || (!!u.tab && u.tab === tabId()) || (u.app && isStandalone())) return 0;
  const limit = u.busy ? SAVE_LIMIT_MS : OTHER_TAB_MS;
  const left = u.at + limit - Date.now();
  return left > limit ? 0 : Math.max(0, left);
}

/** Keeps the entry in step with the form each time the page goes out of sight or away (`read` null: there is none). */
export function followUnsent(read: () => { unsent: Unsent; form: TicketForm } | null) {
  const write = (left: boolean) => {
    const now = read();
    if (now) putUnsent({ ...now.unsent, ...cleanForm(now.form, now.unsent.lost), left });
  };
  const seen = () => { if (document.visibilityState === "hidden") write(false); };
  const leave = () => write(true);
  const back = () => write(false);
  document.addEventListener("visibilitychange", seen);
  window.addEventListener("pagehide", leave);
  window.addEventListener("pageshow", back);
  return {
    leave,
    stop() {
      document.removeEventListener("visibilitychange", seen);
      window.removeEventListener("pagehide", leave);
      window.removeEventListener("pageshow", back);
    },
  };
}

function cleanForm(form: TicketForm, before?: Lost): Pick<Unsent, "form" | "lost"> {
  const { body, files, lost } = cleanDraft(form, before);
  return { form: { ...form, body, files }, lost };
}
