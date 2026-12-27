/**
 * Sounds on this device, while the board is open: one for an urgent alert, and (off until the user picks a sound) one for
 * any other ticket that needs you, which waits for the next summary, and one for a ticket that finishes. Made with Web Audio
 * (no audio files, no network; `soundPlayer.ts` plays them). The choice is kept per device in localStorage. The decisions
 * (did a new one arrive, may this tab play now) are plain functions so they can be tested; `useBoardSounds.ts` wires them
 * to the page.
 */

import type { AlertCard, InboxItem } from "../../lib/api";
import type { MessageSend } from "./helperText";

export type SoundName = "off" | "chime" | "knock" | "bell" | "pop";
/** urgent: an urgent alert; needYou: any other ticket that joins the "need you" list; finished: a run or ticket ended. */
export type SoundEvent = "urgent" | "needYou" | "finished";
export type SoundSettings = Record<SoundEvent, SoundName>;

export const SOUND_NAMES: { value: SoundName; label: string }[] = [
  { value: "off", label: "Off" },
  { value: "chime", label: "Chime" },
  { value: "knock", label: "Knock" },
  { value: "bell", label: "Bell" },
  { value: "pop", label: "Pop" },
];
export const SOUND_DEFAULTS: SoundSettings = { urgent: "chime", needYou: "off", finished: "off" };
const SETTINGS_KEY = "ckanban.sounds";
/** When a tab of this device last played a sound (ms): every tab reads it, so a burst or several tabs give one sound. */
const LAST_KEY = "ckanban.sound-last";
/** At most one sound this often. */
export const SOUND_GAP_MS = 3000;

type Store = Pick<Storage, "getItem" | "setItem">;
const isName = (v: unknown): v is SoundName => SOUND_NAMES.some((n) => n.value === v);

/**
 * This device's choices. Saved before `urgent` was a choice of its own, `needYou` stood for every ticket: Off or a sound
 * the user picked counts for both, while Chime, which that version wrote by itself, only stays for the urgent ones.
 */
export function loadSoundSettings(store: Store | null = safeStore()): SoundSettings {
  try {
    const raw = JSON.parse(store?.getItem(SETTINGS_KEY) ?? "null") as Partial<Record<SoundEvent, unknown>> | null;
    const old = raw && !("urgent" in raw) && isName(raw.needYou) ? raw.needYou : null;
    if (old) return { urgent: old, needYou: old === "chime" ? "off" : old, finished: isName(raw?.finished) ? raw.finished : SOUND_DEFAULTS.finished };
    return {
      urgent: isName(raw?.urgent) ? raw.urgent : SOUND_DEFAULTS.urgent,
      needYou: isName(raw?.needYou) ? raw.needYou : SOUND_DEFAULTS.needYou,
      finished: isName(raw?.finished) ? raw.finished : SOUND_DEFAULTS.finished,
    };
  } catch {
    return { ...SOUND_DEFAULTS };
  }
}

export function saveSoundSettings(s: SoundSettings, store: Store | null = safeStore()) {
  try { store?.setItem(SETTINGS_KEY, JSON.stringify(s)); } catch { /* private mode: the choice lasts this visit only */ }
}

function safeStore(): Store | null {
  try { return typeof localStorage === "undefined" ? null : localStorage; } catch { return null; }
}

/** How long a ticket this tab just moved, unsnoozed or put back with Undo stays "your own doing" for the sounds. */
export const OWN_ACTION_MS = 15_000;
/** `profile/id` -> when this tab last acted on it. Small: only tickets touched in the last few seconds are kept. */
const ownActions = new Map<string, number>();

/** This tab moved, unsnoozed or restored these tickets: their row coming back, or their move to Done, plays no sound. */
export function noteOwnAction(keys: string | readonly string[], now = Date.now()) {
  for (const [k, at] of ownActions) if (now - at >= OWN_ACTION_MS || now < at) ownActions.delete(k);
  for (const k of typeof keys === "string" ? [keys] : keys) ownActions.set(k, now);
}

/** Whether this tab acted on the ticket in the last few seconds. A later return (it really needs you again) counts. */
export function isOwnAction(key: string, now = Date.now()): boolean {
  const at = ownActions.get(key);
  return at !== undefined && now >= at && now - at < OWN_ACTION_MS;
}

/** Something that waits on the user: `id` stays the same for as long as it is the same wait. `ticket` is `profile/id`. */
export type Wait = { id: string; ticket: string | null };

/** A row of the "need you" list. Leaving the list and coming back for the same thing keeps the id; a new question has its own. */
export const listWait = (i: Pick<InboxItem, "profile" | "id" | "attention">): Wait =>
  ({ id: `${i.profile}/${i.id}|${i.attention.kind}|${i.attention.since}`, ticket: `${i.profile}/${i.id}` });
/** An urgent alert: its reminders have the same first message, so they are the same wait. */
export const alertWait = (c: Pick<AlertCard, "firstId" | "board" | "ticketId">): Wait =>
  ({ id: c.firstId, ticket: c.board && c.ticketId ? `${c.board}/${c.ticketId}` : null });

/**
 * The tickets that newly need you: the count went up, and the new entries that aren't the ticket you're looking at,
 * nor one this tab just put back itself (`own`: Undo, Unsnooze).
 * `prev` is null on first load and right after a reconnect: that load only sets the starting point.
 */
export function newNeedsYou(
  prev: readonly Wait[] | null, next: readonly Wait[], watching: string | null, own: (ticket: string) => boolean = () => false,
): Wait[] {
  if (!prev || next.length <= prev.length) return [];
  const was = new Set(prev.map((w) => w.ticket));
  return next.filter((w) => !was.has(w.ticket) && w.ticket !== watching && !own(w.ticket!));
}

/** The urgent alerts this tab hasn't seen yet, except one about the ticket you're looking at. `seen` null: starting point. */
export function newAlerts(seen: ReadonlySet<string> | null, next: readonly Wait[], watching: string | null): Wait[] {
  return seen ? next.filter((w) => !seen.has(w.id) && (w.ticket === null || w.ticket !== watching)) : [];
}

/** The waits that already gave a sound on this device, newest last: shared by its tabs, and kept over a reload. */
const HEARD_KEY = "ckanban.sound-heard";
const HEARD_MAX = 200;
function readHeard(store: Store | null): string[] {
  try {
    const l: unknown = JSON.parse(store?.getItem(HEARD_KEY) ?? "[]");
    return Array.isArray(l) ? l.filter((x) => typeof x === "string") : [];
  } catch { return []; }
}
export function wasHeard(id: string, store: Store | null = safeStore()): boolean {
  return readHeard(store).includes(id);
}
export function noteHeard(ids: readonly string[], store: Store | null = safeStore()) {
  const old = readHeard(store).filter((x) => !ids.includes(x));
  try { store?.setItem(HEARD_KEY, JSON.stringify([...old, ...ids].slice(-HEARD_MAX))); } catch { /* ignore */ }
}

/**
 * Whether a message already made its own sound where this page is: it went out as a notification to this browser, or
 * to another browser on this same computer. The Mac's plain banner (sent without `devices`) has no sound.
 * `push`: this browser gets notifications; `thisMac`: this page runs on the computer the board runs on.
 */
export function soundedHere(sends: readonly Pick<MessageSend, "channel" | "ok" | "devices">[], me: { push: boolean; thisMac: boolean }): boolean {
  return sends.some((s) => s.ok && !!s.devices && (s.channel === "mac" ? me.thisMac : s.channel === "push" && me.push && !me.thisMac));
}

/** What the page remembers of each ticket between updates. */
export type RunSeen = { working: boolean; done: boolean };
export type RunTicket = { id: string; status: string; running?: boolean; outcome?: string | null };

/**
 * Compares the tickets with the last update: `ended` = runs that stopped (any outcome; the tab title's ✓ uses it),
 * `finished` = runs that ended with outcome done, or tickets that moved to Done. A ticket not seen before (first load,
 * another board) is never counted, nor a ticket this tab moved itself (`own`: a drag, Mark done, a swipe).
 * `prev` null = start over (first load, reconnect).
 */
export function runChanges(
  prev: ReadonlyMap<string, RunSeen> | null, tickets: readonly RunTicket[], own: (id: string) => boolean = () => false,
) {
  const next = new Map<string, RunSeen>();
  const ended: string[] = [];
  const finished: string[] = [];
  for (const t of tickets) {
    const now: RunSeen = { working: t.status === "in_progress" || !!t.running, done: t.status === "done" };
    next.set(t.id, now);
    const was = prev?.get(t.id);
    if (!was) continue;
    const stopped = was.working && !now.working;
    if (stopped) ended.push(t.id);
    if (((stopped && t.outcome === "done") || (!was.done && now.done)) && !own(t.id)) finished.push(t.id);
  }
  return { next, ended, finished };
}

/** Which sound to play for one update: urgent wins, then needs you, so a burst gives one sound. */
export function pickSound(now: Record<SoundEvent, boolean>, s: SoundSettings): SoundName | null {
  const event = (["urgent", "needYou", "finished"] as const).find((e) => now[e] && s[e] !== "off");
  return event ? s[event] : null;
}

/** May a sound play now: none played on this device in the last 3 seconds. */
export function mayPlay(last: number | null, now: number, gap = SOUND_GAP_MS): boolean {
  return last === null || !Number.isFinite(last) || now - last >= gap || now < last;
}

/**
 * How long a tab waits before it tries to play: the visible tab at once, a hidden one a moment later, so the tab you're
 * looking at plays and the others see it did (`jitter` spreads hidden tabs apart).
 */
export function playDelay(visible: boolean, jitter: number): number {
  return visible ? 0 : 400 + Math.round(Math.max(0, Math.min(1, jitter)) * 300);
}

/** Takes this device's turn to play: false when another tab (or this one) played in the last 3 seconds. */
export function claimTurn(now: number, store: Store | null = safeStore()): boolean {
  let last: number | null = null;
  try { last = Number(store?.getItem(LAST_KEY) ?? NaN); } catch { /* no storage: this tab decides alone */ }
  if (!mayPlay(Number.isNaN(last) ? null : last, now)) return false;
  try { store?.setItem(LAST_KEY, String(now)); } catch { /* ignore */ }
  return true;
}

/** One tone of a sound: a wave from `freq` (gliding to `to`), starting `at` seconds in, fading out over `dur`. */
export type Tone = { wave: "sine" | "triangle"; freq: number; to?: number; at: number; dur: number; gain: number };

/** The sounds, kept short and soft (gain well under 1). */
export const TONES: Record<Exclude<SoundName, "off">, Tone[]> = {
  chime: [
    { wave: "sine", freq: 880, at: 0, dur: 0.45, gain: 0.14 },
    { wave: "sine", freq: 1318.5, at: 0.13, dur: 0.6, gain: 0.12 },
  ],
  knock: [
    { wave: "triangle", freq: 190, to: 90, at: 0, dur: 0.09, gain: 0.35 },
    { wave: "triangle", freq: 190, to: 90, at: 0.16, dur: 0.09, gain: 0.35 },
  ],
  bell: [
    { wave: "sine", freq: 660, at: 0, dur: 1.1, gain: 0.13 },
    { wave: "sine", freq: 1650, at: 0, dur: 0.5, gain: 0.04 },
  ],
  pop: [
    { wave: "sine", freq: 420, to: 950, at: 0, dur: 0.12, gain: 0.18 },
  ],
};
