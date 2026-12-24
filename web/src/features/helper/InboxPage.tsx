import type { KeyboardEvent } from "react";
import { WaitingCard, type InboxExtra, type useAlertsView } from "../chat/Alerts";
import { HelperStatusLine } from "../chat/Messages";
import { useNow } from "../../hooks/useNow";
import { usePhone } from "../../hooks/usePhone";
import { useSafeClear } from "../../hooks/useSafeClear";
import { briefAsk, InboxList, saidAsk, type InboxProps } from "./Inbox";
import type { InboxRows, UrgentRow } from "./inboxRows";
import { PushHint } from "./PushHint";
import { SwipeRow } from "./SwipeRow";
import { MESSAGES_HASH, rowLine } from "./helper";

/**
 * The Inbox of both layouts: everything that waits on the user in one screen, each ticket once (inboxRows.ts). Urgent
 * alerts first (the cards of the Alerts page, with the ticket's ask, Mark done and Snooze), then the other tickets that
 * need you on every board (InboxList, with Mark done, Snooze and swipes).
 */
export function InboxPage({ onSetupPush, rows, alerts, ...props }: InboxProps & {
  rows: InboxRows;
  alerts: ReturnType<typeof useAlertsView>;
  onSetupPush: () => void;
}) {
  const { helper, inboxState, snoozed = [], onMarkDone, onSnooze } = props;
  const ready = inboxState === "ready";
  const now = useNow();
  const phone = usePhone();
  const { clear, leaving } = useSafeClear();
  const { urgent, rest, total } = rows;
  const handled = alerts.view?.handled.length ?? 0;
  const urgentCard = ({ key, card, item }: UrgentRow) => {
    const done = item && (() => clear(key, () => onMarkDone(item)));
    const snooze = item && (() => clear(key, () => onSnooze(item, true)));
    const line = card.board && helper?.status?.on ? helper.status.lines[`${card.board}/${card.ticketId}`] : undefined;
    const extra: InboxExtra = { ask: item?.ask, brief: briefAsk(item), said: saidAsk(item), told: line?.startsWith("Urgent") ? rowLine(line, []) : undefined, onDone: done, onSnooze: snooze };
    // The same keys as on a row below: d marks done, s snoozes.
    const onKey = (e: KeyboardEvent) => {
      const act = e.key.toLowerCase() === "d" ? done : e.key.toLowerCase() === "s" ? snooze : undefined;
      if (!act || e.metaKey || e.ctrlKey || e.altKey || (e.target as Element).closest("[role=menu]")) return;
      e.preventDefault();
      e.stopPropagation();
      act();
    };
    return (
      <div key={key} className={`urgent-row${leaving(key) ? " leaving" : ""}`} onKeyDown={onKey}>
        <SwipeRow on={phone && !!item} allowed={{ done: true, snooze: true }} onAction={(a) => (a === "done" ? done : snooze)?.() ?? false}>
          <WaitingCard card={card} now={now} onDone={alerts.load} fromInbox inbox={extra} />
        </SwipeRow>
      </div>
    );
  };
  return (
    <main className="phone-inbox" aria-labelledby="phone-inbox-title">
      <h2 id="phone-inbox-title" className="phone-inbox-title">Inbox</h2>
      {helper?.status?.on && <div className="phone-inbox-status"><HelperStatusLine status={helper.status} reach={false} compact bare={!ready} total={total} /></div>}
      {alerts.error && <div className="form-error" role="alert">{alerts.error}</div>}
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
          <InboxList page {...props} items={rest} emptyText={urgent.length ? "Nothing else needs you right now." : undefined} />
        </section>
      )}
      <PushHint onSetup={onSetupPush} />
      {handled > 0 && <a className="link-btn phone-inbox-history" href={MESSAGES_HASH}>Alerts handled in the last 7 days ›</a>}
    </main>
  );
}
