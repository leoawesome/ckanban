import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { STILL_MS, usedLately } from "../../app/newVersion";
import { fits, holdsNotice, nextLook } from "./promptPlace";
import { onlyBaseLayers } from "../../lib/layers";
import { api } from "../../lib/api";
import { CloseIcon } from "../../components/icons";
import { toast } from "../../components/toast";
import { usePhone } from "../../hooks/usePhone";
import { PUSH_CHANGED, pushState, pushSupport, turnOn } from "./push";

/** "Not now" or ×: the time (ms) until which this device isn't asked again. */
export const PUSH_PROMPT_SNOOZE_KEY = "ckanban.pushPromptSnooze";
const SNOOZE_MS = 7 * 24 * 60 * 60 * 1000;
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

/** Float only in a quiet, clear spot. Never reserve space or move focus on arrival. */
export function PushPrompt({ profile, onAsking, page, notice }: {
  profile: string | null;
  onAsking: (asking: boolean) => void;
  page: "chat" | "board" | null;
  notice: boolean;
}) {
  const phone = usePhone();
  const [eligible, setEligible] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const place = phone ? "phone" : page;
  const [phase, setPhase] = useState<"waiting" | "measuring" | NonNullable<typeof place>>("waiting");
  const [announced, setAnnounced] = useState(false);
  const [started] = useState(Date.now);
  const retryAt = useRef(0);
  const card = useRef<HTMLDivElement | null>(null);
  const previous = useRef<HTMLElement | null>(null);
  const attach = useCallback((el: HTMLDivElement | null) => {
    if (!el && card.current?.contains(document.activeElement)) previous.current?.focus({ preventScroll: true });
    card.current = el;
  }, []);
  const allowed = eligible && place && !notice;
  const visible = !!allowed && phase === place;

  useEffect(() => {
    if (pushSupport() !== "ok") return setEligible(false);
    let revision = 0;
    const check = () => {
      const current = ++revision;
      if (snoozed() || Notification.permission === "denied") return setEligible(false);
      pushState().then(s => {
        if (current === revision) setEligible(s.status === "off");
      }).catch(() => { if (current === revision) setEligible(now => now ?? false); });
    };
    check();
    window.addEventListener(PUSH_CHANGED, check);
    window.addEventListener("storage", changed);
    function changed(e: StorageEvent) { if (e.key === PUSH_PROMPT_SNOOZE_KEY) check(); }
    return () => {
      revision++;
      window.removeEventListener(PUSH_CHANGED, check);
      window.removeEventListener("storage", changed);
    };
  }, []);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const report = () => {
      clearTimeout(timer);
      if (document.hidden) return;
      const age = Date.now() - started;
      const asking = eligible !== false && holdsNotice(age, visible);
      onAsking(asking);
      if (asking && !visible) timer = setTimeout(report, 60_000 - age);
    };
    report();
    document.addEventListener("visibilitychange", report);
    return () => { clearTimeout(timer); document.removeEventListener("visibilitychange", report); };
  }, [eligible, visible, started, onAsking]);

  useEffect(() => {
    if (!allowed || phase !== "waiting") return;
    let timer: ReturnType<typeof setTimeout>;
    const look = () => {
      clearTimeout(timer);
      if (document.hidden) return;
      const delay = nextLook(Date.now() - started, usedLately(STILL_MS), retryAt.current);
      if (delay) timer = setTimeout(look, delay);
      else setPhase("measuring");
    };
    look();
    document.addEventListener("visibilitychange", look);
    return () => { clearTimeout(timer); document.removeEventListener("visibilitychange", look); };
  }, [allowed, phase, started]);

  useLayoutEffect(() => {
    const el = card.current;
    if (!el || !place) { setPhase("waiting"); return; }
    const list = place === "chat" ? document.querySelector<HTMLElement>(".chatp-mates-list") : null;
    const measure = () => {
      if (document.hidden) return;
      const missing = place === "chat" ? !list : place === "board" && !document.querySelector("main.board");
      const menu = !phone && !visible && (!onlyBaseLayers() || document.querySelector('[role=menu], [role=listbox], .ai-choose, .link-menu'));
      if (missing || menu || !fits(el, phone, list)) {
        retryAt.current = Date.now() - started + 5000;
        setPhase("waiting");
      } else {
        setPhase(place);
        setAnnounced(true);
      }
    };
    measure();
    if (!visible) return;
    const sizes = new ResizeObserver(measure);
    sizes.observe(el);
    const rows = new MutationObserver(measure);
    if (list) {
      sizes.observe(list);
      rows.observe(list, { childList: true });
    }
    window.addEventListener("resize", measure);
    document.addEventListener("visibilitychange", measure);
    return () => {
      sizes.disconnect();
      rows.disconnect();
      window.removeEventListener("resize", measure);
      document.removeEventListener("visibilitychange", measure);
    };
  }, [allowed, phase, place, phone, started, visible]);

  const noun = deviceNoun();

  const later = () => { snooze(); setEligible(false); };
  const on = async () => {
    setBusy(true);
    try {
      const s = await turnOn();
      if (s === "on") {
        setEligible(false);
        toast(`Alerts on for this ${noun}`, { tone: "ok" });
        // A test alert, so one arrives here right away (this device only).
        const { myId } = await pushState();
        if (myId) await api.pushTest(myId, profile).catch(() => {});
      } else if (s === "denied") {
        // Blocked now: the browser won't ask again; the Notifications settings explain how to allow them.
        setEligible(false);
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
  return <>
    <span className="sr-only" aria-live="polite">{announced ? title : ""}</span>
    {allowed && (visible || phase === "measuring") && (
      <div key={place} ref={attach} className={`push-prompt${phone ? "" : " pc"}${visible ? "" : " measuring"}`}
        role="dialog" aria-modal="false" aria-labelledby="push-prompt-title"
        onFocus={e => {
          if (e.relatedTarget instanceof HTMLElement && !e.currentTarget.contains(e.relatedTarget)) previous.current = e.relatedTarget;
        }}>
        <h3 id="push-prompt-title">{title}</h3>
        <p>Urgent alerts reach {phone ? `this ${noun}` : "you"} even when the board isn't open.</p>
        <div className="push-prompt-acts">
          <button type="button" className="btn primary" disabled={busy} onClick={() => void on()}>{busy ? "Turning on…" : "Turn on"}</button>
          <button type="button" className="btn" disabled={busy} onClick={later}>Not now</button>
        </div>
        {!phone && <button type="button" className="icon-btn" aria-label="Close" title="Not now" disabled={busy} onClick={later}><CloseIcon size={12} /></button>}
      </div>
    )}
  </>;
}
