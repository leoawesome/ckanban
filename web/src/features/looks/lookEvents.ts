// The "shipped" and "landed" moments for looks. The shipping moment (features/ship/) tells every listener when a
// ticket reaches Done or a feature lands; this is the seam a look's frame listens on, so looks don't depend on how the
// board finds out. connectShips (LookView.tsx) wires the shipping moment's events in.
export interface ShipNews { event: "shipped" | "landed"; id: string }

const listeners = new Set<(n: ShipNews) => void>();

export function onShipNews(fn: (n: ShipNews) => void): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

export function emitShipNews(n: ShipNews) {
  for (const f of listeners) f(n);
}
