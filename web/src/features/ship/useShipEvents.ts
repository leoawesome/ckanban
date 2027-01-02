import { useEffect, useRef } from "react";
import { onReconnect } from "../../lib/api";
import { emitShip, mergeShips, shipChanges, type ShipEvent, type ShipTicket } from "./shipEvents";

/**
 * Watches the board shown for cards reaching Done and emits "shipped" / "landed" moments (shipEvents.ts `onShip`).
 * The first load, a reconnect and another board only set the starting point. While the tab is hidden nothing plays:
 * the moments gather and play as one when it shows again (one toast, at most one banner).
 */
export function useShipEvents({ tickets, board }: { tickets: readonly ShipTicket[]; board: string | null }) {
  const prev = useRef<ReturnType<typeof shipChanges>["next"] | null>(null);
  const held = useRef<ShipEvent | null>(null);

  useEffect(() => onReconnect(() => { prev.current = null; }), []);
  useEffect(() => { prev.current = null; held.current = null; }, [board]);
  useEffect(() => {
    const onShow = () => {
      if (document.hidden || !held.current) return;
      const e = held.current;
      held.current = null;
      emitShip(e);
    };
    document.addEventListener("visibilitychange", onShow);
    return () => document.removeEventListener("visibilitychange", onShow);
  }, []);

  useEffect(() => {
    const { next, shipped, landed, moved } = shipChanges(prev.current, tickets);
    prev.current = next;
    if (!board || !shipped.length) return;
    const e: ShipEvent = { board, shipped, landed, moved, live: true };
    if (document.hidden) held.current = mergeShips(held.current, e);
    else emitShip(e);
  }, [tickets, board]);
}
