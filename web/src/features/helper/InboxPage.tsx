import type { InboxItem } from "../../lib/api";
import type { SnoozeLength } from "../../lib/snooze";
import { AlertCards, useAlertsView } from "../chat/Alerts";
import { HelperStatusLine } from "../chat/Messages";
import { InboxList, type InboxHelper } from "./Inbox";
import { PushHint } from "./PushHint";
import { MESSAGES_HASH } from "./helper";

/**
 * The phone's Inbox tab: everything that waits on the user in one screen. Urgent alerts first (the cards of the Alerts
 * page, with the same Open ticket and ⋯ (Stop reminders, Not urgent, Details)), then the tickets that need you on every board (InboxList, with Mark
 * done, Snooze and swipes). Desktop keeps the top bar's Inbox pill and Alerts bell instead.
 */
export function InboxPage({ items, snoozed, onPick, onMarkDone, onSnooze, onSnoozeAll, helper, onSetupPush }: {
  items: InboxItem[];
  snoozed: InboxItem[];
  onPick: (i: InboxItem) => void;
  onMarkDone: (i: InboxItem) => void;
  onSnooze: (i: InboxItem, on: boolean, len?: SnoozeLength) => void;
  onSnoozeAll: (list: InboxItem[]) => void;
  helper?: InboxHelper;
  onSetupPush: () => void;
}) {
  const { view, error, load } = useAlertsView();
  const waiting = view?.waiting ?? [];
  const handled = view?.handled.length ?? 0;
  return (
    <main className="phone-inbox" aria-labelledby="phone-inbox-title">
      <h2 id="phone-inbox-title" className="phone-inbox-title">Inbox</h2>
      {helper?.status?.on && <div className="phone-inbox-status"><HelperStatusLine status={helper.status} reach={false} compact total={items.length} /></div>}
      {error && <div className="form-error" role="alert">{error}</div>}
      {waiting.length > 0 && (
        <section className="phone-inbox-sec" aria-label={`Urgent, ${waiting.length}`}>
          <h3 className="phone-inbox-head">Urgent · {waiting.length}</h3>
          <AlertCards cards={waiting} onDone={load} fromInbox />
        </section>
      )}
      <section className="phone-inbox-sec" aria-label={`Needs you, ${items.length}`}>
        <h3 className="phone-inbox-head">Needs you · {items.length}</h3>
        <InboxList page items={items} snoozed={snoozed} onPick={onPick} onMarkDone={onMarkDone} onSnooze={onSnooze}
          onSnoozeAll={onSnoozeAll} helper={helper} />
      </section>
      <PushHint onSetup={onSetupPush} />
      {handled > 0 && <a className="link-btn phone-inbox-history" href={MESSAGES_HASH}>Alerts handled in the last 7 days ›</a>}
    </main>
  );
}
