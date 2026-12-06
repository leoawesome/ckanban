import { BellIcon } from "../../components/icons";
import { MESSAGES_HASH } from "./helper";

/** "Alerts, 2 waiting" or "Alerts": the bell's name, and the menu and command bar wording. */
export function alertsLabel(count: number): string {
  return count > 0 ? `Alerts, ${count} waiting` : "Alerts";
}

/**
 * The bell in the top bar: opens Alerts (#/~messages). While urgent alerts still wait on the user it gets a red ring and
 * a red number; with none it is a plain bell. `phone` gives it the 44px phone top bar button, otherwise it is sized
 * like the header's other icon buttons (the ⋯ menu).
 */
export function AlertsBell({ count, phone }: { count: number; phone: boolean }) {
  const on = count > 0;
  return (
    <button className={`${phone ? "btn ghost topbar-icon" : "icon-btn"} alerts-bell${on ? " ring" : ""}`}
      aria-label={alertsLabel(count)} title={on ? `${count} urgent ${count === 1 ? "alert waits" : "alerts wait"} on you` : "Alerts"}
      onClick={() => { location.hash = MESSAGES_HASH; }}>
      <BellIcon size={phone ? 20 : 16} />
      {on && <span className="alerts-count" aria-hidden>{count > 99 ? "99+" : count}</span>}
    </button>
  );
}
