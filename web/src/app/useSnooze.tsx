import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import { api, type InboxItem, type Ticket } from "../lib/api";
import { toast } from "../components/toast";
import { tapFailed } from "../components/tapFailed";
import { boardColumnOf, placeLabel } from "../features/board/columns";
import { noteOwnAction } from "../features/helper/sounds";
import { snoozeAgainBody, snoozeBody, snoozeUntil, snoozeWords, type SnoozeLength } from "../lib/snooze";

/**
 * Snooze and Unsnooze of one ticket on any board, from the Inbox and from the board's Tracking row, where a snoozed
 * ticket rests: it leaves the lists and counts at once, the server confirms, and a tap that didn't reach the board says so.
 */
export function useSnooze({ loadInbox, loadTickets, profileName, setInbox, setSnoozed, setTickets, slug, slugRef, snoozed, tickets, track }: {
  loadInbox: () => void;
  loadTickets: (board: string, touched?: string[], full?: boolean) => Promise<void>;
  /** The open board's name, for a ticket the Inbox list doesn't hold yet. */
  profileName: string;
  setInbox: Dispatch<SetStateAction<InboxItem[]>>;
  setSnoozed: Dispatch<SetStateAction<InboxItem[]>>;
  setTickets: Dispatch<SetStateAction<Ticket[]>>;
  slug: string | null;
  slugRef: MutableRefObject<string | null>;
  snoozed: InboxItem[];
  tickets: Ticket[];
  /** Tracking only on or off (useTracking.tsx). */
  track: (board: string, id: string, on: boolean) => Promise<void>;
}) {
  /** says: Unsnooze also says where the card went, with Undo (the board; in the Inbox the row is seen coming back). */
  const inboxSnooze = async (i: InboxItem, on: boolean, len: SnoozeLength = "day", says = false) => {
    // One moment for the end, the request and the message, so all three name the same end.
    const now = Date.now();
    const until = snoozeUntil(len, now), body = snoozeBody(len, now), words = snoozeWords(len, now);
    const other = (x: InboxItem) => x.profile !== i.profile || x.id !== i.id;
    // Your own action: the row coming back (Unsnooze, Undo) plays no "needs you" sound.
    noteOwnAction(`${i.profile}/${i.id}`);
    setInbox((l) => on ? l.filter(other) : [...l.filter(other), { ...i, snoozedUntil: undefined }]);
    setSnoozed((l) => on ? [...l.filter(other), { ...i, snoozedUntil: until }] : l.filter(other));
    if (i.profile === slug) setTickets((ts) => ts.map((t) => (t.id === i.id ? { ...t, attention: on ? null : i.attention, snoozed: on ? { attention: i.attention, until } : null } : t)));
    const merge = (t: Ticket) => { if (i.profile === slugRef.current) setTickets((ts) => ts.map((x) => (x.id === t.id ? { ...x, ...t } : x))); };
    try {
      const t = await (on ? api.snooze(i.profile, i.id, body) : api.unsnooze(i.profile, i.id));
      if (on) toast(<>Snoozed {words}: <b>{i.title}</b></>, { action: { label: "Undo", run: () => { noteOwnAction(`${i.profile}/${i.id}`); void api.unsnooze(i.profile, i.id).then((t) => { merge(t); loadInbox(); }, (e) => tapFailed(e, "unsnooze", i.title)); } } });
      else if (says) {
        const again = () => {
          const body = i.snoozedUntil ? snoozeAgainBody(i.snoozedUntil) : null;
          if (!body) return;
          noteOwnAction(`${i.profile}/${i.id}`);
          void api.snooze(i.profile, i.id, body).then((t) => { merge(t); loadInbox(); }, (e) => tapFailed(e, "snooze", i.title));
        };
        toast(<>Back in {placeLabel(boardColumnOf(t))}: <b>{i.title}</b></>, { action: { label: "Undo", run: again } });
      }
      merge(t);
    } catch (e: any) {
      tapFailed(e, on ? "snooze" : "unsnooze", i.title);
      // Back at once: without a connection the reload below fails too.
      setInbox((l) => on ? [...l.filter(other), i] : l.filter(other));
      setSnoozed((l) => on ? l.filter(other) : [...l.filter(other), i]);
      if (i.profile === slugRef.current) {
        setTickets((ts) => ts.map((t) => (t.id === i.id ? { ...t, attention: on ? i.attention : null, snoozed: on ? null : { attention: i.attention, until: i.snoozedUntil ?? until } } : t)));
        loadTickets(i.profile).catch(() => {});
      }
    }
    loadInbox();
  };
  /**
   * Out of the Tracking row (its button, a drop on Need me, Need me picked in a move list): Tracking only goes off, or
   * the snooze ends. With both, turning Tracking only off ends the snooze too (useTracking.tsx).
   */
  const bringBack = async (board: string, id: string): Promise<void> => {
    const t = slugRef.current === board ? tickets.find((x) => x.id === id) : undefined;
    if (!t?.snoozed || t.tracking?.on) return track(board, id, false);
    const { attention, until } = t.snoozed;
    const item = snoozed.find((i) => i.profile === board && i.id === id) ?? { profile: board, profileName, id, title: t.title, attention };
    return inboxSnooze({ ...item, snoozedUntil: until }, false, "day", true);
  };
  return { bringBack, inboxSnooze };
}
