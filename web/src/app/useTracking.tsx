import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import { api, type InboxItem, type Ticket } from "../lib/api";
import { toast } from "../components/toast";
import { tapFailed } from "../components/tapFailed";
import { clearArrival } from "../features/board/arrivals";
import { boardColumnOf, placeLabel } from "../features/board/columns";
import { noteOwnAction } from "../features/helper/sounds";

/**
 * Tracking only on or off, on any board, from every place the user does it (the board's row, the ticket's ⋯ menu, the
 * Inbox), with one message that names where the card is now and an Undo.
 */
export function useTracking({ inbox, loadInbox, loadTickets, setTickets, slugRef, tickets }: {
  inbox: InboxItem[];
  loadInbox: () => void;
  loadTickets: (board: string, touched?: string[], full?: boolean) => Promise<void>;
  setTickets: Dispatch<SetStateAction<Ticket[]>>;
  slugRef: MutableRefObject<string | null>;
  tickets: Ticket[];
}) {
  const track = async (board: string, id: string, on: boolean, undo = true): Promise<void> => {
    // The user's own action: no sound, and no "a teammate moved this" mark on the card.
    noteOwnAction(`${board}/${id}`);
    const put = (patch: Partial<Ticket>) => {
      if (slugRef.current === board) setTickets((ts) => ts.map((t) => (t.id === id ? { ...t, ...patch } : t)));
    };
    const before = slugRef.current === board ? tickets.find((t) => t.id === id) : undefined;
    // On shows at once. Off waits for the server: only it knows whether the ticket asks for the user (Need me) or not.
    if (on) put({ attention: null, tracking: { on: true, since: new Date().toISOString() } });
    try {
      let saved = await api.updateTicket(board, id, { tracking: on });
      // Brought back while a snooze still runs underneath: that ends too, or the card would stay in the row.
      if (!on && undo && saved.snoozed) saved = await api.unsnooze(board, id);
      put(saved);
      clearArrival(id);
      const at = placeLabel(boardColumnOf(saved));
      // A ticket that works right now goes to Tracking once it stops.
      const says = !on ? `Back in ${at}` : at === "Tracking" ? "Moved to Tracking" : `Tracking only is on. It stays in ${at} for now`;
      if (undo) toast(says, { action: { label: "Undo", run: () => void track(board, id, !on, false) } });
    } catch (e: any) {
      const title = before?.title ?? inbox.find((i) => i.profile === board && i.id === id)?.title;
      tapFailed(e, `turn Tracking only ${on ? "on" : "off"}${title ? " for" : ""}`, title);
      if (on && before) put({ attention: before.attention, tracking: before.tracking });
      if (slugRef.current === board) loadTickets(board, [id]).catch(() => {});
    }
    loadInbox();
  };
  return track;
}
