import { useEffect, useRef, useState } from "react";
import { BellIcon } from "../../components/icons";
import { useLayer } from "../../lib/layers";
import { AlertCards, AlertsEmpty, useAlertsView } from "../chat/Alerts";
import { MESSAGES_HASH } from "./helper";

/** "Alerts, 2 waiting" or "Alerts": the bell's name, and the menu and command bar wording. */
export function alertsLabel(count: number): string {
  return count > 0 ? `Alerts, ${count} waiting` : "Alerts";
}

/**
 * The bell in the top bar. While urgent alerts still wait on the user it gets a red ring and a red number; with none it
 * is a plain bell. On a computer a click opens a popover under it with the waiting alerts (a second click, a click
 * outside or Esc closes it) and "See all alerts" leads to the full page (#/~messages). `phone` gives it the 44px phone
 * top bar button and goes straight to the page (phones use the Inbox tab, so App doesn't show it there today).
 */
export function AlertsBell({ count, phone }: { count: number; phone: boolean }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const bell = useRef<HTMLButtonElement>(null);
  const on = count > 0;
  const back = () => { setOpen(false); bell.current?.focus(); };

  // Esc closes it (a card's ⋯ menu opens above it in the layer stack, so Esc closes that menu first).
  useLayer(back, { active: open });
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!root.current?.contains(e.target as Node)) back();
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  return (
    <div className="alerts-wrap" ref={root}>
      <button ref={bell} className={`${phone ? "btn ghost topbar-icon" : "icon-btn"} alerts-bell${on ? " ring" : ""}`}
        aria-label={alertsLabel(count)} title={on ? `${count} urgent ${count === 1 ? "alert waits" : "alerts wait"} on you` : "Alerts"}
        aria-haspopup={phone ? undefined : "dialog"} aria-expanded={phone ? undefined : open}
        onClick={() => { if (phone) location.hash = MESSAGES_HASH; else setOpen((v) => !v); }}>
        <BellIcon size={phone ? 20 : 16} />
        {on && <span className="alerts-count" aria-hidden>{count > 99 ? "99+" : count}</span>}
      </button>
      {open && <AlertsPop onClose={() => setOpen(false)} />}
    </div>
  );
}

/** The popover's body; mounted only while open, so it loads the alerts when it opens and follows them while it stays. */
function AlertsPop({ onClose }: { onClose: () => void }) {
  const { view, error, load } = useAlertsView();
  const waiting = view?.waiting ?? [];
  return (
    <div className="alerts-pop" role="dialog" aria-label="Alerts">
      <div className="alerts-pop-head">
        <h4>Alerts</h4>
        {view && waiting.length > 0 && <span>{waiting.length} waiting on you</span>}
      </div>
      <div className="alerts-pop-body">
        {error && <div className="form-error" role="alert">{error}</div>}
        {!view && !error && <div className="muted small" role="status"><span className="spinner" /> Loading…</div>}
        {view && (waiting.length ? <AlertCards cards={waiting} onDone={load} onNavigate={onClose} /> : <AlertsEmpty />)}
      </div>
      <a className="alerts-pop-foot" href={MESSAGES_HASH} onClick={onClose}>See all alerts, handled ones too ›</a>
    </div>
  );
}
