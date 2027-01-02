import { useRef, type KeyboardEvent } from "react";
import { WaitingCard, type InboxExtra, type useAlertsView } from "../chat/Alerts";
import { HelperStatusLine } from "../chat/Messages";
import { useNow } from "../../hooks/useNow";
import { usePhone } from "../../hooks/usePhone";
import { useSafeClear } from "../../hooks/useSafeClear";
import { briefAsk, InboxList, LoadNotice, saidAsk, type InboxProps } from "./Inbox";
import type { InboxRows, UrgentRow } from "./inboxRows";
import { PushHint } from "./PushHint";
import { SwipeRow } from "./SwipeRow";
import { rowLine } from "./helper";
import { useInboxKeys } from "./useInboxKeys";
import type { SnoozeLength } from "../../lib/snooze";

/**
 * The Inbox of both layouts: everything that waits on the user in one screen, each ticket once (inboxRows.ts). Urgent
 * alerts first (`WaitingCard`, with the ticket's ask, Mark done and Snooze), then the other tickets that
 * need you on every board (InboxList, with Mark done, Snooze and swipes).
 */
export function InboxPage({ onSetupPush, rows, alerts, focusRequest, onFocusTaken, onLeave, ...props }: InboxProps & {
  rows: InboxRows;
  alerts: ReturnType<typeof useAlertsView>;
  onSetupPush: () => void;
  /** Non-zero: opened by keyboard, so the first card or row gets it (useInboxKeys.ts). */
  focusRequest?: number;
  onFocusTaken?: () => void;
  /** Esc on a computer. */
  onLeave?: () => void;
}) {
  const { helper, inboxState, retryInbox, snoozed = [], onMarkDone, onSnooze } = props;
  const ready = inboxState === "ready";
  const alertsFailed = alerts.state === "failed" || alerts.state === "retrying";
  const now = useNow();
  const phone = usePhone();
  const { clear, leaving } = useSafeClear();
  const { urgent, rest, total } = rows;
  const page = useRef<HTMLElement>(null);
  useInboxKeys(page, { on: !phone, settled: inboxState !== "loading" && alerts.state !== "loading", focusRequest, onFocusTaken, onLeave });
  const urgentCard = ({ key, card, item }: UrgentRow) => {
    const done = item && (() => clear(key, () => onMarkDone(item)));
    const snooze = item && ((len?: SnoozeLength) => clear(key, () => onSnooze(item, true, len)));
    const line = card.board && helper?.status?.on ? helper.status.lines[`${card.board}/${card.ticketId}`] : undefined;
    const extra: InboxExtra = { ask: item?.ask, brief: briefAsk(item), said: saidAsk(item), told: line?.startsWith("Urgent") ? rowLine(line, []) : undefined, onDone: done, onSnooze: snooze };
    // The same keys as on a row below: d marks done, s snoozes; held down, once.
    const onKey = (e: KeyboardEvent) => {
      const act = e.key.toLowerCase() === "d" ? done : e.key.toLowerCase() === "s" ? snooze : undefined;
      if (!act || e.metaKey || e.ctrlKey || e.altKey || (e.target as Element).closest("[role=menu]")) return;
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat) act();
    };
    return (
      <div key={key} className={`urgent-row${leaving(key) ? " leaving" : ""}`} onKeyDown={onKey}>
        <SwipeRow on={phone && !!item} allowed={{ done: true, snooze: true }} onAction={(a) => (a === "done" ? done : snooze)?.() ?? false}>
          <WaitingCard card={card} now={now} onDone={alerts.load} inbox={extra} />
        </SwipeRow>
      </div>
    );
  };
  return (
    <main className="phone-inbox" ref={page} aria-labelledby="phone-inbox-title">
      <h2 id="phone-inbox-title" className="sr-only">Inbox</h2>
      {helper?.status?.on && (!phone || helper.status.problem || helper.status.paused) && <div className="phone-inbox-status"><HelperStatusLine status={helper.status} reach={false} compact bare={phone || !ready || alertsFailed} total={total} /></div>}
      {/* Only beside tickets that loaded: while those fail too, their own line below says both. */}
      {ready && alertsFailed && (
        <LoadNotice retrying={alerts.state === "retrying"} onRetry={alerts.retry}>
          {alerts.view ? "Couldn’t refresh urgent alerts. Showing the last results." : "Couldn’t load urgent alerts."}
        </LoadNotice>
      )}
      {urgent.length > 0 && (
        <section className="phone-inbox-sec" aria-label={`Urgent, ${urgent.length}`}>
          <h3 className="phone-inbox-head">Urgent · {urgent.length}</h3>
          {urgent.map(urgentCard)}
        </section>
      )}
      {!(ready && urgent.length && !rest.length && !snoozed.length) && (
        <section className="phone-inbox-sec" aria-labelledby="needs-you-title">
          {/* Seen only under Urgent: alone, the status line above and "Waiting on you · N" below already say it. */}
          <h3 id="needs-you-title" className={urgent.length ? "phone-inbox-head" : "sr-only"}>Needs you{ready && ` · ${rest.length}`}</h3>
          <InboxList page {...props} items={rest} alertsFailed={alertsFailed} retryInbox={() => { retryInbox(); alerts.retry(); }}
            emptyText={alertsFailed ? "No ticket needs you right now." : urgent.length ? "Nothing else needs you right now." : undefined} />
        </section>
      )}
      <PushHint onSetup={onSetupPush} />
    </main>
  );
}
