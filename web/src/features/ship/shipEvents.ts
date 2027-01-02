// "Shipped" and "landed": a card on the board shown reached Done (any ticket or shown task), or a feature (a main
// ticket) did. Pure (no DOM, no React) for testing. `useShipEvents.ts` feeds it from the page.

import { boardColumnOf, type Status } from "../board/columns";

/** The ticket fields the detection reads (a board Ticket has them all). */
type RunState = {
  outcome?: string | null;
  attention?: { kind: string; since: string } | null;
  snoozed?: { attention: { kind: string }; until: string } | null;
};

export type ShipTicket = RunState & {
  id: string; status: Status; order: number; main?: boolean; pinnedAt?: string | null; slotWait?: { at: string } | null;
  running?: boolean; familyWorking?: number; stepsRunning?: number; familyCard?: { tools: number; tasks?: number } | null; statusAt?: string | null;
};

/**
 * A feature, for the big moment: a main ticket with tasks of its own or a written "Where we are" status. Every ticket
 * the user makes on its own is stored as a main ticket (`main: true`), so `main` alone would make every card "land".
 */
export const isFeatureCard = (t: ShipTicket): boolean => !!t.main && ((t.familyCard?.tools ?? 0) > 0 || (t.familyCard?.tasks ?? 0) > 0 || !!t.statusAt);

type ShipState = "done" | ReturnType<typeof doneWords>;

/**
 * Compares the board's tickets with the last update: `shipped` = cards that reached the Done column since (a feature
 * whose steps still run sits in In Progress until they stop, so it ships then), `landed` = the features among them
 * (isFeatureCard).
 * The same rules as `runChanges` (helper/sounds.ts) except that the user's own moves count: a ticket not seen before
 * (first load, a Done page loading in, another board) is never counted, and `prev` null starts over (first load,
 * reconnect) without counting anything.
 */
export function shipChanges(prev: ReadonlyMap<string, ShipState> | null, tickets: readonly ShipTicket[]) {
  const next = new Map<string, ShipState>();
  const moved = new Set<string>();
  const shipped: string[] = [];
  const landed: string[] = [];
  for (const t of tickets) {
    const done = boardColumnOf(t) === "done";
    // Done clears attention. Remember the same words the Undo note saw before the move.
    next.set(t.id, done ? "done" : doneWords(t));
    const was = prev?.get(t.id);
    if (was === undefined || was === "done" || !done) continue;
    shipped.push(t.id);
    if (was === "Moved to Done") moved.add(t.id);
    else if (isFeatureCard(t)) landed.push(t.id);
  }
  return { next, shipped, landed, moved };
}

/** One moment: the ids that reached Done together. `live`: seen as it happened (false: gathered while the tab was hidden). */
export type ShipEvent = { board: string; shipped: string[]; landed: string[]; moved: ReadonlySet<string>; live: boolean };

/** Joins moments gathered while the tab was hidden into one, played when it shows again. */
export function mergeShips(a: ShipEvent | null, b: ShipEvent): ShipEvent {
  if (!a || a.board !== b.board) return { ...b, live: false };
  const shipped = [...new Set([...a.shipped, ...b.shipped])];
  // If a ticket was reopened and closed again, its last move wins.
  const latest = new Set(b.shipped);
  const landed = [...a.landed.filter((id) => !latest.has(id)), ...b.landed];
  const moved = new Set([...a.moved].filter((id) => !latest.has(id)));
  for (const id of b.moved) moved.add(id);
  return { board: b.board, shipped, landed, moved, live: false };
}

/**
 * What one moment shows: a toast for the plain tickets (one: "Shipped: <title>", several: "Shipped N tickets"), and at
 * most one "Feature landed" banner (the first feature, with how many more landed with it). Features have the banner
 * instead of a toast; the user's own single move already gets its "Shipped" toast with Undo (`own`).
 */
export function shipPlan(e: Pick<ShipEvent, "shipped" | "landed">, own: (id: string) => boolean = () => false) {
  const landed = new Set(e.landed);
  const plain = e.shipped.filter((id) => !landed.has(id));
  const toastIds = plain.length === 1 && own(plain[0]) ? [] : plain;
  return {
    toast: toastIds.length ? toastIds : null,
    banner: e.landed.length ? { id: e.landed[0], more: e.landed.length - 1 } : null,
  };
}

/** A task or question can still need attention after the ticket's own run succeeded. */
export function doneWords(t?: RunState | null): "Shipped" | "Moved to Done" {
  const kind = (t?.attention ?? t?.snoozed?.attention)?.kind;
  return ["stopped", "blocked", "failed", "needs_input", "limit"].includes(t?.outcome ?? "")
    || ["blocked", "failed", "questions", "limit"].includes(kind ?? "") ? "Moved to Done" : "Shipped";
}

/** The banner's line under a feature's title: "5 tasks · 2 days", from what the page holds (no extra request). */
export function landedLine(t: { createdAt?: string; familyCard?: { tasks?: number; tools: number } | null }, now = Date.now()): string {
  const parts: string[] = [];
  const tasks = t.familyCard ? t.familyCard.tasks || t.familyCard.tools : 0;
  if (tasks > 0) parts.push(`${tasks} ${tasks === 1 ? "task" : "tasks"}`);
  const since = t.createdAt ? Date.parse(t.createdAt) : NaN;
  if (Number.isFinite(since) && now >= since) {
    const days = Math.floor((now - since) / 86_400_000);
    parts.push(days < 1 ? "under a day" : `${days} ${days === 1 ? "day" : "days"}`);
  }
  return parts.join(" · ");
}

const listeners = new Set<(e: ShipEvent) => void>();

/** Hear every shipping moment (the board's stamp and banner). Returns the unsubscribe. */
export function onShip(fn: (e: ShipEvent) => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

export function emitShip(e: ShipEvent) {
  for (const fn of [...listeners]) fn(e);
}
