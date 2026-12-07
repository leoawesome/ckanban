import { useEffect, useState } from "react";
import { CloseIcon } from "../../components/icons";
import { PUSH_HINT_KEY, pushSupport } from "./push";

const done = () => {
  try {
    return localStorage.getItem(PUSH_HINT_KEY) === "1";
  } catch {
    return true;
  }
};

/**
 * On the phone's Alerts page in an iPhone Safari tab, which can't get alerts until the board is on the Home Screen:
 * Show me how opens the Notifications dialog with those steps. Gone for good after Show me how, Not now or ×.
 */
export function PushHint({ onSetup }: { onSetup: () => void }) {
  const [show, setShow] = useState(false);

  useEffect(() => {
    const support = pushSupport();
    // Everywhere else the board-wide "Get alerts on this phone?" card (PushPrompt) asks.
    if (!done() && support === "ios-browser") setShow(true);
  }, []);

  const close = () => {
    try { localStorage.setItem(PUSH_HINT_KEY, "1"); } catch {}
    setShow(false);
  };
  const on = () => {
    close();
    onSetup();
  };

  if (!show) return null;
  return (
    <div className="push-hint" role="status">
      <div className="push-hint-text">
        <b>Add to Home Screen to get alerts</b>
        <span className="muted small">Safari only shows alerts from the board once it is on your Home Screen.</span>
        <div className="push-actions">
          <button className="btn primary small" onClick={on}>Show me how</button>
          <button className="btn small" onClick={close}>Not now</button>
        </div>
      </div>
      <button className="icon-btn" aria-label="Close" title="Don't show again" onClick={close}><CloseIcon size={12} /></button>
    </div>
  );
}
