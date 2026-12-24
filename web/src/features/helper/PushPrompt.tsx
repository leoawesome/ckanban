import { useEffect, useState } from "react";
import { api } from "../../lib/api";
import { CloseIcon } from "../../components/icons";
import { toast } from "../../components/toast";
import { usePhone } from "../../hooks/usePhone";
import { PUSH_CHANGED, pushState, pushSupport, turnOn } from "./push";

/** "Not now" or ×: the time (ms) until which this device isn't asked again. */
export const PUSH_PROMPT_SNOOZE_KEY = "ckanban.pushPromptSnooze";
const SNOOZE_MS = 7 * 24 * 60 * 60 * 1000;
/** Wait for the board to settle before asking, so the card doesn't jump in while the page is still loading. */
const SHOW_DELAY_MS = 1500;

const snoozed = () => {
  try {
    return Number(localStorage.getItem(PUSH_PROMPT_SNOOZE_KEY) || 0) > Date.now();
  } catch {
    return true;
  }
};
const snooze = () => {
  try { localStorage.setItem(PUSH_PROMPT_SNOOZE_KEY, String(Date.now() + SNOOZE_MS)); } catch {}
};

/** What to call this device in the prompt: by what it is, not by the window's width. */
export function deviceNoun(): "phone" | "iPad" | "computer" {
  const ua = navigator.userAgent;
  if (/iPad/.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)) return "iPad";
  return /iPhone|iPod|Android|Mobile/.test(ua) ? "phone" : "computer";
}

/**
 * Asks to turn on alerts while this device gets none and the browser can still ask: a bottom card on phones, a slim
 * banner under the header on computers. Never shown when alerts are on, blocked (the Notifications settings say how
 * to unblock), or impossible here (not https, no push, an iPhone Safari tab before Add to Home Screen). Not now / ×
 * hide it for 7 days on this device. Turn on asks the browser, then sends a test alert to this device only.
 */
export function PushPrompt({ profile, onAsking }: {
  profile: string | null;
  /** Whether it asks, or may in a moment (it isn't known yet): the notice about alerts waits for the answer. */
  onAsking?: (asking: boolean) => void;
}) {
  const phone = usePhone();
  /** Null: not known yet. */
  const [show, setShow] = useState<boolean | null>(null);
  useEffect(() => onAsking?.(show !== false), [show]);
  const [busy, setBusy] = useState(false);
  // On phones the card sits just above the bottom tabs (PhoneNav), which stay usable.
  const [above, setAbove] = useState<number | null>(null);

  useEffect(() => {
    if (pushSupport() !== "ok") return setShow(false);
    let live = true;
    const never = () => snoozed() || Notification.permission === "denied";
    const check = () => {
      if (never()) { setShow(false); return; }
      pushState().then((s) => { if (live) setShow(s.status === "off"); }).catch(() => { if (live) setShow((now) => now ?? false); });
    };
    if (never()) setShow(false);
    const timer = setTimeout(check, SHOW_DELAY_MS);
    // Turned on (or off) in the Notifications settings: follow along.
    const onChanged = () => check();
    window.addEventListener(PUSH_CHANGED, onChanged);
    return () => { live = false; clearTimeout(timer); window.removeEventListener(PUSH_CHANGED, onChanged); };
  }, []);

  useEffect(() => {
    if (!show || !phone) return;
    const place = () => {
      const nav = document.querySelector(".phone-nav");
      const r = nav?.getBoundingClientRect();
      setAbove(r && r.height > 0 ? window.innerHeight - r.top : null);
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [show, phone]);

  if (!show) return null;
  const noun = deviceNoun();

  const later = () => { snooze(); setShow(false); };
  const on = async () => {
    setBusy(true);
    try {
      const s = await turnOn();
      if (s === "on") {
        setShow(false);
        toast(`Alerts on for this ${noun}`, { tone: "ok" });
        // A test alert, so one arrives here right away (this device only).
        const { myId } = await pushState();
        if (myId) await api.pushTest(myId, profile).catch(() => {});
      } else if (s === "denied") {
        // Blocked now: the browser won't ask again; the Notifications settings explain how to allow them.
        setShow(false);
      } else {
        // The browser's question was closed without an answer: same as Not now.
        later();
      }
    } catch (e) {
      toast(`Couldn't turn on alerts: ${(e as Error).message}`, { tone: "error" });
    } finally {
      setBusy(false);
    }
  };

  const title = `Get alerts on this ${noun}?`;
  const turnOnBtn = (cls: string) => (
    <button type="button" className={`btn primary${cls}`} disabled={busy} onClick={() => void on()}>{busy ? "Turning on…" : "Turn on"}</button>
  );

  if (phone) {
    return (
      <div className="push-prompt" style={above === null ? undefined : { bottom: `calc(${above}px + var(--sp-3))` }} role="dialog" aria-modal="false" aria-labelledby="push-prompt-title">
        <h3 id="push-prompt-title">{title}</h3>
        <p>Urgent alerts reach this {noun} even when the board isn't open.</p>
        <div className="push-prompt-acts">
          {turnOnBtn("")}
          <button type="button" className="btn" disabled={busy} onClick={later}>Not now</button>
        </div>
      </div>
    );
  }
  return (
    <div className="banner info push-banner" role="status">
      <span><b>{title}</b> <span className="muted">Urgent alerts reach you even when the board isn't open.</span></span>
      {turnOnBtn(" small")}
      <button type="button" className="btn small" disabled={busy} onClick={later}>Not now</button>
      <button type="button" className="icon-btn" aria-label="Close" title="Not now" disabled={busy} onClick={later}><CloseIcon size={12} /></button>
    </div>
  );
}
