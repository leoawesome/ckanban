import { useEffect, useRef } from "react";
import { onReconnect } from "../../lib/api";
import { canPlay, playSound, unlockAudioOnGesture } from "./soundPlayer";
import { claimTurn, isOwnAction, loadSoundSettings, newNeedsYou, pickSound, playDelay, runChanges, type RunSeen, type RunTicket } from "./sounds";

/**
 * Plays this device's sounds (sounds.ts) while the board is open:
 * - needs you: the Inbox's "need you" list (the number on the top bar and the app icon) gained a ticket, other than the
 *   one open in a visible tab or one this tab just put back itself (Undo, Unsnooze: `noteOwnAction`);
 * - finished: a ticket on the board shown ended its run with outcome done, or moved to Done (not by this tab).
 * The first load and the load after a reconnect only set the starting point. One sound per update, at most one per 3
 * seconds on this device, played by one tab: the visible tab at once, a hidden one only if no tab played meanwhile.
 * `onRunsEnded` gets every run that stopped (any outcome), for the tab title's ✓.
 */
export function useBoardSounds({ needYouKeys, watching, tickets, board, onRunsEnded }: {
  /** `profile/id` of each ticket in the "need you" list; null until the Inbox first loads. */
  needYouKeys: string[] | null;
  /** `profile/id` of the ticket open on screen, or null. */
  watching: string | null;
  /** The board's tickets (only the board shown: other boards' runs give no "finished" sound). */
  tickets: readonly RunTicket[];
  board: string | null;
  onRunsEnded?: (ids: string[]) => void;
}) {
  const prevNeed = useRef<string[] | null>(null);
  const prevRuns = useRef<Map<string, RunSeen> | null>(null);
  const pending = useRef<{ needYou: boolean; finished: boolean }>({ needYou: false, finished: false });
  const timer = useRef<ReturnType<typeof setTimeout>>();
  const watchingRef = useRef(watching);
  watchingRef.current = watching;
  const endedRef = useRef(onRunsEnded);
  endedRef.current = onRunsEnded;

  useEffect(() => unlockAudioOnGesture(), []);
  // Events were missed while away: what the reload brings is not "new", so start over.
  useEffect(() => onReconnect(() => { prevNeed.current = null; prevRuns.current = null; }), []);
  // Another board: its tickets are a fresh start, not "moved to Done".
  useEffect(() => { prevRuns.current = null; }, [board]);
  useEffect(() => () => clearTimeout(timer.current), []);

  const schedule = () => {
    if (timer.current) return;
    const visible = !document.hidden;
    timer.current = setTimeout(() => {
      timer.current = undefined;
      const want = pending.current;
      pending.current = { needYou: false, finished: false };
      const name = pickSound(want.needYou, want.finished, loadSoundSettings());
      // A tab whose audio isn't awake (no click on it yet) leaves the turn to another tab.
      if (name && canPlay() && claimTurn(Date.now())) playSound(name);
    }, playDelay(visible, Math.random()));
  };

  useEffect(() => {
    if (!needYouKeys) return;
    const watchingNow = document.hidden ? null : watchingRef.current;
    const rose = newNeedsYou(prevNeed.current, needYouKeys, watchingNow, (k) => isOwnAction(k));
    prevNeed.current = needYouKeys;
    if (rose) { pending.current.needYou = true; schedule(); }
  }, [needYouKeys]);

  useEffect(() => {
    const { next, ended, finished } = runChanges(prevRuns.current, tickets, (id) => !!board && isOwnAction(`${board}/${id}`));
    prevRuns.current = next;
    if (ended.length) endedRef.current?.(ended);
    if (finished.length) { pending.current.finished = true; schedule(); }
  }, [tickets]);
}
