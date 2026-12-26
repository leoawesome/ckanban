// What the user answered on this page, until the ticket says how it goes on: the row then tells it. And which row of the
// list has its question open: the chat leaves that one out, so a question never stands on the page twice.
import { useEffect, useSyncExternalStore } from "react";
import type { PageTicket, PageTicketState, TicketAnswer } from "../../lib/api";
import { ANSWERED_PREFIX, browserStore, forget, loadSaved, save } from "../../lib/drafts";
import { keyOf } from "./useAllTickets";

/** `text` null: skipped. `pressed`: `text` is the button he pressed. */
interface Sent { id: string; text: string | null; pressed?: true }

const listeners = new Set<() => void>();
const changed = () => listeners.forEach((f) => f());
const listen = (f: () => void) => { listeners.add(f); return () => { listeners.delete(f); }; };
const storeKey = (key: string) => ANSWERED_PREFIX + key;
/** For a browser that keeps nothing (storage off). */
const here = new Map<string, Sent>();

export function noteAnswer(key: string, sent: Sent) {
  if (browserStore()) save(browserStore(), storeKey(key), sent);
  else here.set(key, sent);
  changed();
}
const sentFor = (key: string) => here.get(key) ?? loadSaved<Sent>(browserStore(), storeKey(key));

/** What a row says of its question: open to answer, just answered, or neither. */
export interface RowAnswer {
  /** The question as it can be answered here; null: not here, or it is answered. */
  open: TicketAnswer | null;
  /** A card in the ticket has to be read first: Answer opens it there. */
  there: boolean;
  /** "You answered: ...", "You pressed Start work." */
  said: string | null;
  /** The board may still say "Needs you" for a moment after the answer. */
  state: PageTicketState;
}
/** Whether what was sent still says something about the ticket as it is. */
export function rowAnswer(t: PageTicket, sent: Sent | null): RowAnswer {
  const same = !!sent && t.answer?.id === sent.id;
  const goesOn = !!sent && !t.answer && (t.state === "working" || t.state === "waiting");
  const said = !sent || !(same || goesOn) ? null : sent.text === null ? "You skipped this question." : sent.pressed ? `You pressed ${sent.text}.` : `You answered: ${sent.text}`;
  const there = !same && !!t.answer?.buttons?.some((b) => b.do === "open");
  return { open: same || there ? null : t.answer ?? null, there, said, state: same ? (sent.text === null ? "waiting" : "working") : t.state };
}
export function useRowAnswer(t: PageTicket): RowAnswer {
  const key = keyOf(t);
  const raw = useSyncExternalStore(listen, () => JSON.stringify(sentFor(key)));
  const sent = JSON.parse(raw) as Sent | null;
  const row = rowAnswer(t, sent);
  // It asks something else by now, or is done: the next time it works, that is about something else.
  const old = !!sent && row.said === null;
  useEffect(() => {
    if (!old) return;
    here.delete(key);
    forget(browserStore(), storeKey(key));
    changed();
  }, [old, key]);
  return row;
}

let listed: string | null = null;
/** The ticket whose question is open in the list. */
export const useListed = () => useSyncExternalStore(listen, () => listed);
export function setListed(key: string | null) {
  if (listed === key) return;
  listed = key;
  changed();
}
