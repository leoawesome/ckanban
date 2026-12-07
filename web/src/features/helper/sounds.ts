/**
 * Sounds on this device: a short sound when a ticket needs you or finishes, while the board is open. Made with Web Audio
 * (no audio files, no network; `soundPlayer.ts` plays them). The choice is kept per device in localStorage. The decisions
 * (did a new one arrive, may this tab play now) are plain functions so they can be tested; `useBoardSounds.ts` wires them
 * to the page.
 */

export type SoundName = "off" | "chime" | "knock" | "bell" | "pop";
export type SoundEvent = "needYou" | "finished";
export type SoundSettings = Record<SoundEvent, SoundName>;

export const SOUND_NAMES: { value: SoundName; label: string }[] = [
  { value: "off", label: "Off" },
  { value: "chime", label: "Chime" },
  { value: "knock", label: "Knock" },
  { value: "bell", label: "Bell" },
  { value: "pop", label: "Pop" },
];
export const SOUND_DEFAULTS: SoundSettings = { needYou: "chime", finished: "off" };
const SETTINGS_KEY = "ckanban.sounds";
/** When a tab of this device last played a sound (ms): every tab reads it, so a burst or several tabs give one sound. */
const LAST_KEY = "ckanban.sound-last";
/** At most one sound this often. */
export const SOUND_GAP_MS = 3000;

type Store = Pick<Storage, "getItem" | "setItem">;
const isName = (v: unknown): v is SoundName => SOUND_NAMES.some((n) => n.value === v);

export function loadSoundSettings(store: Store | null = safeStore()): SoundSettings {
  try {
    const raw = JSON.parse(store?.getItem(SETTINGS_KEY) ?? "null") as Partial<Record<SoundEvent, unknown>> | null;
    return {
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

/**
 * Whether a ticket newly needs you: the count went up and one of the new entries isn't the ticket you're looking at,
 * nor one this tab just put back itself (`own`: Undo, Unsnooze).
 * `prev` is null on first load and right after a reconnect: that load only sets the starting point.
 * Keys are `profile/id`.
 */
export function newNeedsYou(
  prev: readonly string[] | null, next: readonly string[], watching: string | null, own: (key: string) => boolean = () => false,
): boolean {
  if (!prev || next.length <= prev.length) return false;
  const was = new Set(prev);
  return next.some((k) => !was.has(k) && k !== watching && !own(k));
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

/** Which sound to play for one update: needs you wins, so a burst gives one sound. */
export function pickSound(needYou: boolean, finished: boolean, s: SoundSettings): SoundName | null {
  if (needYou && s.needYou !== "off") return s.needYou;
  if (finished && s.finished !== "off") return s.finished;
  return null;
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
