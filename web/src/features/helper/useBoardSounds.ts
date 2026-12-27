import { useEffect, useRef } from "react";
import { onReconnect, type AlertCard, type InboxItem } from "../../lib/api";
import { alertedHere } from "./alertedHere";
import { canPlay, playSound, unlockAudioOnGesture } from "./soundPlayer";
import {
  alertWait, claimTurn, isOwnAction, listWait, loadSoundSettings, newAlerts, newNeedsYou, noteHeard, pickSound, playDelay, runChanges, wasHeard,
  type RunSeen, type RunTicket, type SoundEvent, type Wait,
} from "./sounds";

/**
 * Plays this device's sounds (sounds.ts) while the board is open:
 * - urgent: a new urgent alert (never its reminders), other than one about the ticket open in a visible tab, and not when
 *   its notification already sounds here (`alertedHere.ts`);
 * - needs you (off by default: these wait for the next summary): the Inbox's "need you" list (the number on the top bar
 *   and the app icon) gained a ticket without an urgent alert, other than the one open in a visible tab or one this tab
 *   just put back itself (Undo, Unsnooze: `noteOwnAction`);
 * - finished: a ticket on the board shown ended its run with outcome done, or moved to Done (not by this tab).
 * One wait gives one sound: `noteHeard` keeps the ones that did, also when a ticket leaves the list and comes back.
 * The first load and the load after a reconnect only set the starting point. One sound per update, at most one per 3
 * seconds on this device, played by one tab: the visible tab at once, a hidden one only if no tab played meanwhile.
 * `onRunsEnded` gets every run that stopped (any outcome), for the tab title's ✓.
 */
export function useBoardSounds({ inbox, alerts, watching, tickets, board, onRunsEnded }: {
  /** The "need you" list; null until the Inbox first loads. */
  inbox: readonly InboxItem[] | null;
  /** The urgent alerts still waiting; null until they first load. */
  alerts: readonly AlertCard[] | null;
  /** `profile/id` of the ticket open on screen, or null. */
  watching: string | null;
  /** The board's tickets (only the board shown: other boards' runs give no "finished" sound). */
  tickets: readonly RunTicket[];
  board: string | null;
  onRunsEnded?: (ids: string[]) => void;
}) {
  const prevNeed = useRef<Wait[] | null>(null);
  /** The urgent alerts this tab has seen; `alertsFresh` false: the next load only adds to it. */
  const seenAlerts = useRef(new Set<string>());
  const alertsFresh = useRef(false);
  const prevRuns = useRef<Map<string, RunSeen> | null>(null);
  /** The waits to sound for; `finished` has none of its own. */
  const pending = useRef<Record<SoundEvent, string[]>>({ urgent: [], needYou: [], finished: [] });
  const timer = useRef<ReturnType<typeof setTimeout>>();
  const watchingRef = useRef(watching);
  watchingRef.current = watching;
  const endedRef = useRef(onRunsEnded);
  endedRef.current = onRunsEnded;

  useEffect(() => unlockAudioOnGesture(), []);
  // Events were missed while away: what the reload brings is not "new", so start over.
  useEffect(() => onReconnect(() => { prevNeed.current = null; alertsFresh.current = false; prevRuns.current = null; }), []);
  // Another board: its tickets are a fresh start, not "moved to Done".
  useEffect(() => { prevRuns.current = null; }, [board]);
  useEffect(() => () => clearTimeout(timer.current), []);

  const schedule = () => {
    if (timer.current) return;
    const visible = !document.hidden;
    timer.current = setTimeout(() => {
      timer.current = undefined;
      const want = pending.current;
      pending.current = { urgent: [], needYou: [], finished: [] };
      const s = loadSoundSettings();
      // Looked at now, not when it arrived: another tab may have played for it meanwhile.
      const urgent = want.urgent.filter((id) => !wasHeard(id));
      const needYou = want.needYou.filter((id) => !wasHeard(id));
      const name = pickSound({ urgent: urgent.length > 0, needYou: needYou.length > 0, finished: want.finished.length > 0 }, s);
      // A tab whose audio isn't awake (no click on it yet) leaves the turn to another tab.
      if (!name || !canPlay() || !claimTurn(Date.now())) return;
      noteHeard([...(s.urgent === "off" ? [] : urgent), ...(s.needYou === "off" ? [] : needYou)]);
      playSound(name);
    }, playDelay(visible, Math.random()));
  };

  const watchingNow = () => (document.hidden ? null : watchingRef.current);

  useEffect(() => {
    if (!inbox) return;
    const list = inbox.map(listWait);
    const urgent = new Set(alerts?.map((c) => alertWait(c).ticket));
    const rose = newNeedsYou(prevNeed.current, list, watchingNow(), (k) => isOwnAction(k)).filter((w) => !urgent.has(w.ticket));
    prevNeed.current = list;
    if (rose.length) { pending.current.needYou.push(...rose.map((w) => w.id)); schedule(); }
  }, [inbox]);

  useEffect(() => {
    if (!alerts) return;
    const list = alerts.map(alertWait);
    const fresh = newAlerts(alertsFresh.current ? seenAlerts.current : null, list, watchingNow());
    alertsFresh.current = true;
    for (const w of list) seenAlerts.current.add(w.id);
    // The ticket may have sounded already when it joined the list, a moment before the teammate called it urgent.
    const heard = (w: Wait) => inbox?.some((i) => listWait(i).ticket === w.ticket && wasHeard(listWait(i).id));
    for (const w of fresh.filter((w) => !heard(w))) {
      void alertedHere(w.id).then((sounded) => {
        if (sounded) return;
        pending.current.urgent.push(w.id);
        schedule();
      });
    }
  }, [alerts]);

  useEffect(() => {
    const { next, ended, finished } = runChanges(prevRuns.current, tickets, (id) => !!board && isOwnAction(`${board}/${id}`));
    prevRuns.current = next;
    if (ended.length) endedRef.current?.(ended);
    if (finished.length) { pending.current.finished.push(...finished); schedule(); }
  }, [tickets]);
}
