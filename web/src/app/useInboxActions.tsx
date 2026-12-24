import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import { api, COLUMNS, type InboxItem, type Status, type Ticket } from "../lib/api";
import { toast } from "../components/toast";
import { tapFailed } from "../components/tapFailed";
import { noteOwnAction } from "../features/helper/sounds";
import { snoozeBody, snoozeUntil, snoozeWords, type SnoozeLength } from "../lib/snooze";

/** One line for a tap on several tickets, with the first one's reason. */
function someFailed(what: string, all: PromiseSettledResult<unknown>[]) {
  const failed = all.filter((r) => r.status === "rejected");
  if (failed.length) tapFailed(failed[0].reason, `${what} ${failed.length} of ${all.length} tickets`);
}

/** Inbox triage on any board: Done, snooze, snooze all, Tracking only and open (moved from App.tsx). */
export function useInboxActions({
  loadInbox, loadTickets, move, openTicket, setInbox, setSlug, setSnoozed, setTickets, slug, slugRef, track,
}: {
  loadInbox: () => void;
  loadTickets: (board: string, touched?: string[], full?: boolean) => Promise<void>;
  move: (id: string, status: Status, order?: number | undefined, undo?: boolean, confirmed?: boolean) => Promise<void>;
  openTicket: (id: string, board?: string | null) => void;
  setInbox: Dispatch<SetStateAction<InboxItem[]>>;
  setSlug: Dispatch<SetStateAction<string | null>>;
  setSnoozed: Dispatch<SetStateAction<InboxItem[]>>;
  setTickets: Dispatch<SetStateAction<Ticket[]>>;
  slug: string | null;
  slugRef: MutableRefObject<string | null>;
  track: (board: string, id: string, on: boolean) => Promise<void>;
}) {
  // Inbox triage on any board: the entry leaves the list (and the counts) at once, the server confirms.
  const inboxDone = async (i: InboxItem) => {
    noteOwnAction(`${i.profile}/${i.id}`);
    setInbox((l) => l.filter((x) => x !== i));
    setSnoozed((l) => l.filter((x) => x !== i));
    if (i.profile === slug) return move(i.id, "done").finally(loadInbox);
    try {
      const before = await api.ticket(i.profile, i.id).catch(() => null);
      const tracked = !!before?.tracking?.on;
      await api.updateTicket(i.profile, i.id, { status: "done", ...(tracked ? { tracking: false } : {}) });
      toast(<>Moved <b>{i.title}</b> to Done</>, before && before.status !== "done" ? {
        action: {
          label: "Undo",
          run: () => { noteOwnAction(`${i.profile}/${i.id}`); void api.updateTicket(i.profile, i.id, { status: before.status, order: before.order, ...(tracked ? { tracking: true } : {}) }).then(loadInbox,
            (e) => tapFailed(e, "move", i.title, ` to ${COLUMNS.find((c) => c.id === before.status)?.label ?? before.status}`)); },
        },
      } : undefined);
    } catch (e: any) {
      tapFailed(e, "mark", i.title, " done");
      loadInbox();
    }
  };
  const inboxSnooze = async (i: InboxItem, on: boolean, len: SnoozeLength = "day") => {
    const until = snoozeUntil(len);
    // Your own action: the row coming back (Unsnooze, Undo) plays no "needs you" sound.
    noteOwnAction(`${i.profile}/${i.id}`);
    if (on) {
      setInbox((l) => l.filter((x) => x !== i));
      setSnoozed((l) => [...l, { ...i, snoozedUntil: until }]);
    } else {
      setSnoozed((l) => l.filter((x) => x !== i));
      setInbox((l) => [...l, { ...i, snoozedUntil: undefined }]);
    }
    if (i.profile === slug) setTickets((ts) => ts.map((t) => (t.id === i.id ? { ...t, attention: on ? null : i.attention, snoozed: on ? { attention: i.attention, until } : null } : t)));
    try {
      const t = await (on ? api.snooze(i.profile, i.id, snoozeBody(len)) : api.unsnooze(i.profile, i.id));
      const merge = (t: Ticket) => { if (i.profile === slugRef.current) setTickets((ts) => ts.map((x) => (x.id === t.id ? { ...x, ...t } : x))); };
      if (on) toast(<>Snoozed <b>{i.title}</b> {snoozeWords(len)}</>, { action: { label: "Undo", run: () => { noteOwnAction(`${i.profile}/${i.id}`); void api.unsnooze(i.profile, i.id).then((t) => { merge(t); loadInbox(); }, (e) => tapFailed(e, "unsnooze", i.title)); } } });
      merge(t);
    } catch (e: any) {
      tapFailed(e, on ? "snooze" : "unsnooze", i.title);
      if (i.profile === slugRef.current) {
        setTickets((ts) => ts.map((t) => (t.id === i.id ? { ...t, attention: on ? i.attention : null, snoozed: on ? null : { attention: i.attention, until: i.snoozedUntil ?? until } } : t)));
        loadTickets(i.profile).catch(() => {});
      }
    }
    loadInbox();
  };
  /** Tracking only (a Need me row's ⋯): the row leaves at once; the message's Undo brings it back, with no alert. */
  const inboxTrack = (i: InboxItem) => {
    setInbox((l) => l.filter((x) => x !== i));
    setSnoozed((l) => l.filter((x) => x !== i));
    return track(i.profile, i.id, true);
  };
  /** Snooze all (the Inbox's Older group): each for a day, one toast with one Undo. */
  const inboxSnoozeAll = async (list: InboxItem[]) => {
    if (!list.length) return;
    const until = new Date(Date.now() + 24 * 3600_000).toISOString();
    const keys = new Set(list.map((i) => `${i.profile}/${i.id}`));
    const hit = (x: InboxItem) => keys.has(`${x.profile}/${x.id}`);
    setInbox((l) => l.filter((x) => !hit(x)));
    setSnoozed((l) => [...l.filter((x) => !hit(x)), ...list.map((i) => ({ ...i, snoozedUntil: until }))]);
    const here = new Map(list.filter((i) => i.profile === slug).map((i) => [i.id, i]));
    if (here.size) setTickets((ts) => ts.map((t) => {
      const i = here.get(t.id);
      return i ? { ...t, attention: null, snoozed: { attention: i.attention, until } } : t;
    }));
    const done = await Promise.allSettled(list.map((i) => api.snooze(i.profile, i.id)));
    const ok = list.filter((_, n) => done[n].status === "fulfilled");
    const lost = new Set(list.filter((i) => !ok.includes(i) && i.profile === slugRef.current).map((i) => i.id));
    if (lost.size) setTickets((ts) => ts.map((t) => (lost.has(t.id) ? { ...t, attention: here.get(t.id)?.attention ?? t.attention, snoozed: null } : t)));
    someFailed("snooze", done);
    if (ok.length) {
      toast(<>Snoozed {ok.length} {ok.length === 1 ? "ticket" : "tickets"} for a day</>, {
        action: {
          label: "Undo",
          run: () => {
            noteOwnAction(ok.map((i) => `${i.profile}/${i.id}`));
            void Promise.allSettled(ok.map((i) => api.unsnooze(i.profile, i.id))).then((back) => {
              someFailed("unsnooze", back);
              loadInbox();
              if (slugRef.current) loadTickets(slugRef.current).catch(() => {});
            });
          },
        },
      });
    }
    if (slug) loadTickets(slug).catch(() => {});
    loadInbox();
  };

  const openFrom = (board: string, id: string) => {
    if (board !== slug) setSlug(board);
    openTicket(id, board);
  };
  return { inboxDone, inboxSnooze, inboxSnoozeAll, inboxTrack, openFrom };
}
