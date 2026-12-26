import { inTicketFrame } from "./ticketFrame";
import type { useAppKeys } from "./useAppKeys";
import { snoozeAgainBody } from "../lib/snooze";
import { useState, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import { api, COLUMNS, NotStarted, type Status, type Ticket } from "../lib/api";
import { parkNeedsConfirm } from "../features/family/familyActions";
import { toast } from "../components/toast";
import { tapFailed } from "../components/tapFailed";
import { clearArrival } from "../features/board/arrivals";
import { boardColumnOf, leavesTracking, placeLabel } from "../features/board/columns";
import { noteOwnAction } from "../features/helper/sounds";
import { isUnderway, sawNeedMe, sawStatus, type Saw } from "../features/ticket/startOnce";
import { maySetDone } from "../features/share/store";
import { doneWords } from "../features/ship/shipEvents";
import { markLeaving } from "../features/ship/shipFx";
import { cardGrid, focusedCard, focusCard } from "./hash";

/** Moving, marking done, starring and pinning cards, with the feature park confirm (moved from App.tsx). */
export function useCardMoves({ bringBack, live, loadTickets, setTickets, slug, slugRef, tickets }: {
  live: ReturnType<typeof useAppKeys>["live"];
  loadTickets: (board: string, touched?: string[], full?: boolean) => Promise<void>;
  setTickets: Dispatch<SetStateAction<Ticket[]>>;
  slug: string | null;
  slugRef: MutableRefObject<string | null>;
  tickets: Ticket[];
  /** Out of the Tracking row: Tracking only off, or the snooze ended (useSnooze.tsx). */
  bringBack: (board: string, id: string) => Promise<void>;
}) {
  // A feature card (main ticket with tool tickets) dragged to Backlog or Done: one confirm first (familyActions.ts).
  const [parkAsk, setParkAsk] = useState<{ id: string; status: "backlog" | "done"; order?: number; saw: Saw } | null>(null);
  // rests: Undo of a move out of the Tracking row puts it back there: Tracking only on again, or snoozed until the same end.
  // given: what the page showed at the press, where a question came in between or another list showed the ticket.
  const move = async (id: string, status: Status, order?: number, undo = true, confirmed = false, rests?: Pick<Ticket, "tracking" | "snoozed">, given?: Saw) => {
    const tracking = !!rests?.tracking;
    const board = slug!;
    const before = tickets.find((t) => t.id === id);
    // Need me picked for a tracked or snoozed card: the same as Bring back.
    if (status === "review" && !rests && (before?.tracking?.on || before?.snoozed)) return bringBack(board, id);
    const now = live.current.tickets.find((t) => t.id === id);
    const saw = given ?? (status !== "done" ? sawStatus(status, now?.status) : undo ? sawNeedMe(now) : {});
    // The open ticket's Start work or Move to Planning is still on its way.
    if (isUnderway(board, id)) return;
    if (!confirmed && before && parkNeedsConfirm(before, status)) {
      setParkAsk({ id, status: status as "backlog" | "done", order, saw });
      return;
    }
    // Done ends sharing: asked before the card moves.
    if (status === "done" && !(await maySetDone(board, id))) return;
    // You moved it yourself: it isn't "new" where it lands, and plays no sound (finished, or back in the Inbox by Undo).
    clearArrival(id);
    noteOwnAction(`${board}/${id}`);
    // Into Done: its card is copied as it leaves, for the shipping moment (ship/).
    if (status === "done") markLeaving([id]);
    // A tracked card moved by hand leaves Tracking only, in the same save, and a snoozed one is snoozed no more: else it
    // would jump back to the Tracking row.
    const leaves = !rests && !!before && leavesTracking(before, status);
    const untrack = leaves && !!before.tracking?.on;
    // The server ends a snooze when the status changes; dropped on its own status's tile, it takes a call of its own.
    const wakes = leaves && !!before.snoozed && before.status === status;
    setTickets((ts) => ts.map((t) => (t.id === id ? {
      ...t, status, ...(order === undefined ? {} : { order }),
      ...(untrack ? { tracking: null } : tracking ? { attention: null, tracking: { on: true, since: new Date().toISOString() } } : {}),
      ...(leaves && before.snoozed ? { snoozed: null, ...(wakes ? { attention: before.snoozed.attention } : {}) } : rests?.snoozed ? { attention: null, snoozed: rests.snoozed } : {}),
    } : t)));
    try {
      if (wakes) await api.unsnooze(board, id);
      let saved = await api.updateTicket(board, id, { status, ...saw, ...(order === undefined ? {} : { order }), ...(untrack ? { tracking: false } : tracking ? { tracking } : {}) });
      // Tracking only hid a snooze that still runs.
      if (leaves && saved.snoozed) saved = await api.unsnooze(board, id);
      const again = rests?.snoozed && !tracking ? snoozeAgainBody(rests.snoozed.until) : null;
      if (again) saved = await api.snooze(board, id, again);
      if ((leaves || rests) && slugRef.current === board) {
        setTickets((ts) => ts.map((t) => (t.id === id ? { ...t, ...saved } : t)));
        clearArrival(id);
      }
      if (undo && before && (leaves || before.status !== status)) {
        // Out of the Tracking row, a card that asks for the user shows in Need me whatever column was picked: name that place.
        const label = leaves ? placeLabel(boardColumnOf(saved)) : COLUMNS.find((c) => c.id === status)?.label ?? status;
        // Done is a shipping moment (ship/ShipMoment.tsx): this toast is its "Shipped", with Undo.
        toast(status === "done" ? <>{doneWords(before)}: <b>{before.title}</b></> : <>Moved to {label}: <b>{before.title}</b></>, {
          action: { label: "Undo", run: () => {
            if (slugRef.current === board) return void move(id, before.status, before.order, false, false, leaves ? { tracking: before.tracking, snoozed: before.snoozed } : undefined);
            elsewhere(board, id, before.title, { status: before.status, order: before.order, ...(leaves && before.tracking?.on ? { tracking: true } : {}) });
          } },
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
        ? { ...t, status: before.status, order: before.order, tracking: before.tracking, attention: before.attention, snoozed: before.snoozed } : t)));
      // Its id goes along: a Done card beyond the first page comes back where it was.
      loadTickets(board, [id]).catch(() => {});
    }
  };

  /** Undo beside the chat, where the next ticket is often on another board: that board gets it without being shown. */
  const elsewhere = (board: string, id: string, title: string, back: Parameters<typeof api.updateTicket>[2]) => {
    if (!inTicketFrame()) return;
    noteOwnAction(`${board}/${id}`);
    api.updateTicket(board, id, back).catch((e) => tapFailed(e, "undo the change to", title));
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
        action: { label: "Undo", run: () => (slugRef.current === board ? pin(id, !on, false) : elsewhere(board, id, t.title, { pinned: !on })) },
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
