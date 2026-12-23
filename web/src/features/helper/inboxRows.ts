import { useCallback, useEffect, useMemo, useState } from "react";
import type { AlertCard, AlertsView, InboxItem } from "../../lib/api";
import { isSignInCard } from "./helperText";

/** An urgent card of the Inbox, with the waiting ticket it stands for (none: the alert is about no waiting ticket). */
export interface UrgentRow { key: string; card: AlertCard; item?: InboxItem }
export interface InboxRows {
  urgent: UrgentRow[];
  /** The waiting tickets without an urgent alert. */
  rest: InboxItem[];
  /** The Inbox's one number: its cards and rows, so each ticket counts once. */
  total: number;
}

/**
 * Each ticket once: one with a waiting urgent alert is only an urgent card, the rest are rows, and an alert about no
 * ticket is a card of its own. `waiting` null (the alerts are loading, or failed): every ticket keeps its row. A ticket
 * with two alerts shows one card, a sign-in first (its task goes on after it), else the newest. `settled` tickets were
 * just marked done here and snoozed ones sit under Snoozed, so their alerts leave at once, before the server says so.
 */
export function inboxRows(items: InboxItem[], snoozed: InboxItem[], waiting: AlertCard[] | null, settled: ReadonlySet<string> = new Set()): InboxRows {
  const open = new Map(items.map((i) => [`${i.profile}/${i.id}`, i]));
  const gone = new Set([...snoozed.map((i) => `${i.profile}/${i.id}`), ...settled]);
  const rows = new Map<string, UrgentRow>();
  // An alert about several tickets is one card for each (older servers don't name them: one card, and their rows stay).
  const cards = (waiting ?? []).flatMap((c) => (c.each?.length ? c.each.map((e) => ({ ...c, ...e, oneLine: e.title ?? c.oneLine, tickets: 1 })) : [c]));
  for (const card of cards) {
    const ticket = card.board && card.ticketId ? `${card.board}/${card.ticketId}` : null;
    const item = ticket ? open.get(ticket) : undefined;
    if (ticket && !item && gone.has(ticket)) continue;
    const key = ticket ?? card.id;
    const other = rows.get(key);
    if (!other) rows.set(key, { key, card, item });
    else if (isSignInCard(card) && !isSignInCard(other.card)) other.card = card;
  }
  const urgent = [...rows.values()];
  const rest = items.filter((i) => !rows.has(`${i.profile}/${i.id}`));
  return { urgent, rest, total: urgent.length + rest.length };
}

/** The Inbox's rows and number, for the page and every badge. `settle`: the user just marked this ticket done or tracked. */
export function useInboxRows(items: InboxItem[], snoozed: InboxItem[], view: AlertsView | null): InboxRows & { settle: (i: InboxItem) => void } {
  const [settled, setSettled] = useState<ReadonlySet<string>>(new Set());
  const settle = useCallback((i: InboxItem) => setSettled((s) => new Set(s).add(`${i.profile}/${i.id}`)), []);
  // Back in the list (Undo, or the move failed) or its alert ended: nothing to hide any more.
  useEffect(() => {
    if (!settled.size) return;
    const alerts = new Set(view?.waiting.flatMap((c) => c.each ?? [c]).map((c) => `${c.board}/${c.ticketId}`));
    const keep = [...settled].filter((k) => alerts.has(k) && !items.some((i) => `${i.profile}/${i.id}` === k));
    if (keep.length < settled.size) setSettled(new Set(keep));
  }, [items, view, settled]);
  const rows = useMemo(() => inboxRows(items, snoozed, view?.waiting ?? null, settled), [items, snoozed, view, settled]);
  return { ...rows, settle };
}
