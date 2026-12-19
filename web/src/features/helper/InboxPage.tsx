import { AlertCards, useAlertsView } from "../chat/Alerts";
import { HelperStatusLine } from "../chat/Messages";
import { InboxList, type InboxProps } from "./Inbox";
import { PushHint } from "./PushHint";
import { MESSAGES_HASH } from "./helper";

/**
 * The phone's Inbox tab: everything that waits on the user in one screen. Urgent alerts first (the cards of the Alerts
 * page, with the same Open ticket and ⋯ (Stop reminders, Not urgent, Details)), then the tickets that need you on every board (InboxList, with Mark
 * done, Snooze and swipes). Desktop keeps the top bar's Inbox pill and Alerts bell instead.
 */
export function InboxPage({ onSetupPush, ...props }: InboxProps & {
  onSetupPush: () => void;
}) {
  const { items, helper, inboxState } = props;
  const ready = inboxState === "ready";
  const { view, error, load } = useAlertsView();
  const waiting = view?.waiting ?? [];
  const handled = view?.handled.length ?? 0;
  return (
    <main className="phone-inbox" aria-labelledby="phone-inbox-title">
      <h2 id="phone-inbox-title" className="phone-inbox-title">Inbox</h2>
      {helper?.status?.on && <div className="phone-inbox-status"><HelperStatusLine status={helper.status} reach={false} compact bare={!ready} total={items.length} /></div>}
      {error && <div className="form-error" role="alert">{error}</div>}
      {waiting.length > 0 && (
        <section className="phone-inbox-sec" aria-label={`Urgent, ${waiting.length}`}>
          <h3 className="phone-inbox-head">Urgent · {waiting.length}</h3>
          <AlertCards cards={waiting} onDone={load} fromInbox />
        </section>
      )}
      <section className="phone-inbox-sec" aria-labelledby="needs-you-title">
        <h3 id="needs-you-title" className="phone-inbox-head">Needs you{ready && ` · ${items.length}`}</h3>
        <InboxList page {...props} />
      </section>
      <PushHint onSetup={onSetupPush} />
      {handled > 0 && <a className="link-btn phone-inbox-history" href={MESSAGES_HASH}>Alerts handled in the last 7 days ›</a>}
    </main>
  );
}
