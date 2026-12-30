import { InboxIcon } from "../components/icons";
import { inboxSays } from "./PhoneNav";

/** The Inbox and its count on a computer: an icon in the top bar, with its name (`named`) in the Chat page's row. */
export function InboxButton({ total, urgent, current, named, onOpen }: {
  total: number;
  /** How many of them are urgent: the count is red. */
  urgent: number;
  /** The Inbox is the page showing. */
  current?: boolean;
  named?: boolean;
  onOpen: () => void;
}) {
  return (
    <button type="button" className={named ? "btn ghost icon-label" : "icon-btn topbar-btn"} aria-current={current ? "page" : undefined}
      aria-label={total ? `Inbox, ${inboxSays(total, urgent)}` : "Inbox"} title="Inbox (I)" onClick={onOpen}>
      <InboxIcon size={16} />{named && <span className="btn-word">Inbox</span>}
      {!!total && <span className={`topbar-count${urgent > 0 ? " urgent" : ""}`} aria-hidden>{total > 99 ? "99+" : total}</span>}
    </button>
  );
}
