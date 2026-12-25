// The messages an AI has ready to send (the ticket's `sendCards`): which one an alert asked for, what the user typed
// or ticked on a card, and where the cards go in the chat. The card itself is SendCard.tsx.
import { useSyncExternalStore } from "react";
import type { SendCard } from "../../lib/api";
import type { BoxKind } from "../board/attentionGoal";

function store<T>(first: T) {
  let value = first;
  const subs = new Set<() => void>();
  return {
    get: () => value,
    set(v: T) {
      value = v;
      for (const f of [...subs]) f();
    },
    subscribe(f: () => void) {
      subs.add(f);
      return () => { subs.delete(f); };
    },
  };
}

// ---- the card an alert or Check asked for ----

/**
 * A tap on an alert about a message, or on Check: the ticket opens on its Chat tab, and the card takes this once it is
 * drawn. edit: with its text open to change. focus: the keyboard goes back on its Edit button.
 * box: Add keys or Connect a service instead of a card (null); the chat takes it, and focus puts the keyboard in its first
 * field (a connect box has none: on the box, not on its button).
 */
export interface CardAsk { board: string; ticket: string; card: string | null; box?: BoxKind; edit: boolean; focus?: boolean }

const ask = store<CardAsk | null>(null);

/** "#/<board>/<ticketId>?card=<id>[&edit=1][&read=<messageId>]": what it asks for, and the address without card and edit. */
export function cardFromHash(hash: string): { ask: CardAsk; hash: string } | null {
  const m = /^#\/([^/?]+)\/([^/?]+)\?(.*)$/.exec(hash);
  if (!m) return null;
  const q = new URLSearchParams(m[3]);
  const card = q.get("card");
  if (!card) return null;
  const edit = q.get("edit") === "1";
  q.delete("card");
  q.delete("edit");
  const rest = q.toString();
  try {
    return { ask: { board: decodeURIComponent(m[1]), ticket: decodeURIComponent(m[2]), card, edit }, hash: `#/${m[1]}/${m[2]}${rest ? `?${rest}` : ""}` };
  } catch {
    return null;
  }
}

/** Takes the card out of the address (same history entry), before anything reads the ticket from it. */
export function takeCardFromHash(): void {
  const r = cardFromHash(location.hash);
  if (!r) return;
  history.replaceState(history.state, "", r.hash);
  ask.set(r.ask);
}

export const askCard = (a: CardAsk) => ask.set(a);
export const finishCardAsk = () => ask.set(null);
export const useCardAsk = (): CardAsk | null => useSyncExternalStore(ask.subscribe, ask.get);

// ---- what the user has open on the cards ----

/**
 * text: the field is open with this in it. version: of the card it was opened on. placedAt: the time the card was placed
 * by then (placeTime), which it keeps until the field closes. always: the box is ticked.
 */
export interface CardDraft { text?: string; version?: number; placedAt?: string; always?: boolean }

// Kept outside the cards: typed text survives another tab of the ticket, and "Send all" sees the ticks.
const drafts = store<Readonly<Record<string, CardDraft>>>({});

export function setCardDraft(id: string, d: CardDraft | null): void {
  const { [id]: old, ...rest } = drafts.get();
  const next: Readonly<Record<string, CardDraft>> = d ? { ...rest, [id]: { ...old, ...d } } : rest;
  const now = Object.fromEntries(Object.entries(next).flatMap(([k, v]) => (v.text !== undefined && v.placedAt ? [[k, v.placedAt]] : [])));
  if (JSON.stringify(now) !== JSON.stringify(held)) held = now;
  drafts.set(next);
}
export const useCardDrafts = () => useSyncExternalStore(drafts.subscribe, drafts.get);

/** Cards whose text field is open, with the time each is placed by meanwhile. The same object while he types. */
let held: Readonly<Record<string, string>> = {};
export const heldPlaces = () => held;
export const useHeldPlaces = () => useSyncExternalStore(drafts.subscribe, heldPlaces);

// ---- what a card says ----

export const canAlways = (c: SendCard) => c.kind === "status" && !!c.slack?.thread;

/** It waits for the user's Send, or for another try. */
export const asksUser = (c: SendCard) => c.state === "waiting" || c.state === "failed";

/** The AI had its yes, its run is over, and it never said whether the message went out. It may still say so while it works again. */
export const unsure = (c: SendCard, running: boolean) => c.state === "approved" && !!c.unsure && (!!c.from || !running);

/** The time a card is placed by: when the AI last changed it, else when it was offered. */
export const placeTime = (c: SendCard) => c.askedAt ?? c.at;

/** Whole seconds left to undo, 0 to 10 (a phone's clock may be off). */
export const secondsLeft = (goAt: string | undefined, now: number) => Math.min(10, Math.max(0, Math.ceil((Date.parse(goAt ?? "") - now) / 1000) || 0));

/**
 * Where the cards go in the chat (place: placeByTime over the loaded messages) and which waiting one is the last. One
 * that still asks something but is older than the loaded messages goes at the end, so Check always finds it. end: the
 * place after the last message, null while the chat loads. who: each message's speaker; a card goes after the last reply
 * of the turn that offered it or last changed it: the chat follows its end, so a reply under the card pushes its text
 * out of view. held (heldPlaces): one whose text field is open stands still.
 */
export function placeSendCards(cards: readonly SendCard[], place: (cards: SendCard[]) => Map<number, SendCard[]>, end: number | null, who: readonly string[] = [], held: Readonly<Record<string, string>> = {}): { at: Map<number, SendCard[]>; last?: string } {
  const shown = cards.filter((c) => c.state !== "withdrawn" && typeof c.text === "string");
  if (!shown.length || end === null) return { at: new Map() };
  const at = new Map<number, SendCard[]>();
  const timed = new Map(shown.map((c) => [{ ...c, at: (asksUser(c) && held[c.id]) || placeTime(c) }, c]));
  for (const [from, list] of [...place([...timed.keys()].sort((a, b) => a.at.localeCompare(b.at)))].sort((a, b) => a[0] - b[0])) {
    let i = from;
    while (who[i] === "claude") i++;
    at.set(i, [...(at.get(i) ?? []), ...list.map((c) => timed.get(c)!)]);
  }
  const drawn = new Set([...at.values()].flat());
  const lost = shown.filter((c) => !drawn.has(c) && c.state !== "sent" && c.state !== "dismissed");
  if (lost.length) at.set(end, [...lost, ...(at.get(end) ?? [])]);
  const last = [...at].sort((a, b) => a[0] - b[0]).flatMap(([, l]) => l).filter((c) => c.state === "waiting").at(-1)?.id;
  return { at, last };
}
