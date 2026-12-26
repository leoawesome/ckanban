import { useSyncExternalStore } from "react";
import { api, showTicket, START_LIMIT_MS, subscribe, type Status, type Ticket } from "../../lib/api";
import { placeOf } from "../board/columns";

/** What is on its way for a ticket: Start work ("Starting…"), Move to Planning ("Moving…"), or another column. */
export type Underway = "start" | "plan" | "status";

// One lock per ticket for every way in (buttons, keys, the phone's bar, the chat, a proposal card), kept outside React so
// it holds when the panel is closed and opened again. It ends with the answer, not with the live update: a start from
// Backlog can put the ticket in Planning, where Start work stands again.
const underway = new Map<string, Underway>();
const listeners = new Set<() => void>();
const keyOf = (slug: string, id: string) => `${slug}/${id}`;
const listen = (fn: () => void) => {
  listeners.add(fn);
  return () => void listeners.delete(fn);
};
const changed = () => listeners.forEach((fn) => fn());

export const isUnderway = (slug: string, id: string) => underway.has(keyOf(slug, id));
export const useUnderway = (slug: string, id: string): Underway | undefined => useSyncExternalStore(listen, () => underway.get(keyOf(slug, id)));

/** Runs `send`, or nothing while something else is on its way for this ticket. */
export async function once(slug: string, id: string, kind: Underway, send: () => Promise<unknown>): Promise<void> {
  const key = keyOf(slug, id);
  if (underway.has(key)) return;
  underway.set(key, kind);
  changed();
  try {
    await send();
  } finally {
    underway.delete(key);
    changed();
  }
}

/** The status the page showed goes along with every start: the board then leaves work alone that began meanwhile. */
export const sawStatus = (to: Status, shown: Status | undefined) =>
  shown && (to === "planning" || to === "ready" || to === "in_progress") ? { sawStatus: shown } : {};

/** What goes along with a press: the status the page showed. */
export type Saw = { sawStatus?: Status };

/**
 * Mark done on a ticket the page showed in Need me with no AI at work: the board then refuses it when a run started
 * meanwhile, rather than end that run. Shown as working it sends nothing: there Done is meant to stop the run. A run can
 * go on while the status is still `review`, so the status alone doesn't say it.
 */
export const sawNeedMe = (t: Ticket | undefined): Saw => (t && !t.running && placeOf(t) === "review" ? { sawStatus: "review" } : {});

/** Moves a ticket to another status, once. `how`: what a start from outside the ticket's chat says with it. */
export const sendStatus = (slug: string, ticket: { id: string; status?: Status }, status: Status,
  kind: Underway = status === "planning" ? "plan" : status === "ready" || status === "in_progress" ? "start" : "status", how: { oneSession?: true; answers?: string } = {}) =>
  once(slug, ticket.id, kind, async () => {
    let moved = false;
    const off = subscribe((e) => { if (e.type === "ticket.updated" && e.profile === slug && e.ticket.id === ticket.id && e.ticket.status !== ticket.status) moved = true; });
    try {
      const saved = await api.updateTicket(slug, ticket.id, { status, ...sawStatus(status, ticket.status), ...how }, undefined, START_LIMIT_MS);
      // The button must not come back for the moment until the live update. One that came first is newer than this answer.
      if (saved?.id === ticket.id && !moved) showTicket(slug, saved);
    } finally {
      off();
    }
  });
