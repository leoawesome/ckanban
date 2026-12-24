import type { useAppKeys } from "./useAppKeys";
import { useState, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import { api, COLUMNS, NotStarted, type Status, type Ticket } from "../lib/api";
import { parkNeedsConfirm } from "../features/family/familyActions";
import { toast } from "../components/toast";
import { tapFailed } from "../components/tapFailed";
import { clearArrival } from "../features/board/arrivals";
import { boardColumnOf, leavesTracking, placeLabel } from "../features/board/columns";
import { noteOwnAction } from "../features/helper/sounds";
import { markLeaving } from "../features/ship/shipFx";
import { cardGrid, focusedCard, focusCard } from "./hash";

/** Moving, marking done, starring and pinning cards, with the feature park confirm (moved from App.tsx). */
export function useCardMoves({ live, loadTickets, setTickets, slug, slugRef, tickets, track }: {
  live: ReturnType<typeof useAppKeys>["live"];
  loadTickets: (board: string, touched?: string[], full?: boolean) => Promise<void>;
  setTickets: Dispatch<SetStateAction<Ticket[]>>;
  slug: string | null;
  slugRef: MutableRefObject<string | null>;
  tickets: Ticket[];
  /** Tracking only on or off (useTracking.tsx). */
  track: (board: string, id: string, on: boolean) => Promise<void>;
}) {
  // A feature card (main ticket with tool tickets) dragged to Backlog or Done: one confirm first (familyActions.ts).
  const [parkAsk, setParkAsk] = useState<{ id: string; status: "backlog" | "done"; order?: number } | null>(null);
  // tracking: Undo of a move that turned Tracking only off turns it on again in the same save.
  const move = async (id: string, status: Status, order?: number, undo = true, confirmed = false, tracking?: true) => {
    const board = slug!;
    const before = tickets.find((t) => t.id === id);
    // Need me picked for a tracked card: the same as Bring back.
    if (status === "review" && !tracking && before?.tracking?.on) return track(board, id, false);
    if (!confirmed && before && parkNeedsConfirm(before, status)) {
      setParkAsk({ id, status: status as "backlog" | "done", order });
      return;
    }
    // You moved it yourself: it isn't "new" where it lands, and plays no sound (finished, or back in the Inbox by Undo).
    clearArrival(id);
    noteOwnAction(`${board}/${id}`);
    // Into Done: its card is copied as it leaves, for the shipping moment (ship/).
    if (status === "done") markLeaving([id]);
    // A tracked card moved by hand leaves Tracking only, in the same save: else it would jump back to the Tracking row.
    const leaves = !tracking && !!before && leavesTracking(before, status);
    setTickets((ts) => ts.map((t) => (t.id === id ? {
      ...t, status, ...(order === undefined ? {} : { order }),
      ...(leaves ? { tracking: null } : tracking ? { attention: null, tracking: { on: true, since: new Date().toISOString() } } : {}),
    } : t)));
    try {
      const saved = await api.updateTicket(board, id, { status, ...(order === undefined ? {} : { order }), ...(leaves ? { tracking: false } : tracking ? { tracking } : {}) });
      if ((leaves || tracking) && slugRef.current === board) {
        setTickets((ts) => ts.map((t) => (t.id === id ? { ...t, ...saved } : t)));
        clearArrival(id);
      }
      if (undo && before && (leaves || before.status !== status)) {
        // Off Tracking only, a card that asks for the user shows in Need me whatever column was picked: name that place.
        const label = leaves ? placeLabel(boardColumnOf(saved)) : COLUMNS.find((c) => c.id === status)?.label ?? status;
        // Done is a shipping moment (ship/ShipMoment.tsx): this toast is its "Shipped", with Undo.
        toast(status === "done" ? <>Shipped: <b>{before.title}</b></> : <>Moved to {label}: <b>{before.title}</b></>, {
          action: { label: "Undo", run: () => { if (slugRef.current === board) move(id, before.status, before.order, false, false, leaves || undefined); } },
        });
      }
    } catch (e: any) {
      // Not now in the daemon's start box is a quiet cancel: the card just goes back.
      if (!(e instanceof NotStarted)) {
        if (status === "done") tapFailed(e, "mark", before?.title ?? "the ticket", " done");
        else tapFailed(e, "move", before?.title ?? "the ticket", ` to ${COLUMNS.find((c) => c.id === status)?.label ?? status}`);
      }
      // Back at once: without a connection the reload below fails too, and the card would stay where it isn't.
      if (before && slugRef.current === board) setTickets((ts) => ts.map((t) => (t.id === id
        ? { ...t, status: before.status, order: before.order, tracking: before.tracking, attention: before.attention } : t)));
      // Its id goes along: a Done card beyond the first page comes back where it was.
      loadTickets(board, [id]).catch(() => {});
    }
  };

  // D on a focused Review card; focus stays at the same spot on the board for the next key.
  const markDone = (id: string) => {
    if (tickets.find((t) => t.id === id)?.status !== "review") return;
    const pos = focusedCard(cardGrid());
    void move(id, "done");
    setTimeout(() => focusCard(pos));
  };
  // 📌 Pin to the top of its column, or unpin (card button, P, ticket panel, ⌘K): shows at once, with Undo; Done cards can't be pinned.
  const pin = (id: string, on: boolean, undo = true) => {
    const t = live.current.tickets.find((x) => x.id === id);
    const board = slug;
    if (!t || !board || (on && t.status === "done") || on === !!t.pinnedAt) return;
    setTickets((ts) => ts.map((x) => (x.id === id ? { ...x, pinnedAt: on ? new Date().toISOString() : null } : x)));
    api.updateTicket(board, id, { pinned: on }).then(() => {
      if (undo) toast(<>{on ? "Pinned" : "Unpinned"} <b>{t.title}</b></>, {
        action: { label: "Undo", run: () => { if (slugRef.current === board) pin(id, !on, false); } },
      });
    }, (e) => {
      tapFailed(e, on ? "pin" : "unpin", t.title);
      if (slugRef.current === board) setTickets((ts) => ts.map((x) => (x.id === id ? { ...x, pinnedAt: t.pinnedAt } : x)));
      loadTickets(board, [id]).catch(() => {});
    });
  };
  const togglePin = (id: string) => {
    const t = tickets.find((x) => x.id === id);
    if (t) pin(id, !t.pinnedAt);
  };
  return { markDone, move, parkAsk, pin, setParkAsk, togglePin };
}
