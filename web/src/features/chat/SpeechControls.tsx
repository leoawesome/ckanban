import { useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { useLayer } from "../../lib/layers";
import { CheckIcon, CloseIcon } from "../../components/icons";
import { appendWords, Speech } from "./speech";

function Wave({ speech }: { speech: Speech }) {
  const path = useRef<SVGPathElement>(null);
  useLayoutEffect(() => {
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
    const history = new Array<number>(60).fill(0);
    let quiet = 8;
    speech.level = volume => {
      quiet = volume > 0.05 ? 0 : quiet + 1;
      history.shift();
      history.push(volume);
      // Hold a single sound indicator across small pauses when motion is reduced.
      const bars = history.map((value, i) => {
        const height = 1 + Math.round(11 * (reduced.matches ? (quiet < 8 ? 0.5 : 0) : value));
        return `M${3 + 6 * i} ${14 - height}v${2 * height}`;
      });
      path.current?.setAttribute("d", bars.join(""));
    };
    speech.level(0);
    return () => { speech.level = undefined; };
  }, [speech]);
  return <span className="speech-wave" aria-hidden="true">
    <svg width="100%" height="28" preserveAspectRatio="none" viewBox="0 0 360 28">
      <path ref={path} stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
    </svg>
  </span>;
}

function Clock() {
  const [seconds, setSeconds] = useState(0);
  useLayoutEffect(() => {
    const start = Date.now();
    const timer = setInterval(() => setSeconds(Math.min(300, Math.floor((Date.now() - start) / 1000))), 1000);
    return () => clearInterval(timer);
  }, []);
  return <span aria-hidden="true">{Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}</span>;
}

export type SpeechDraft = (change: (before: string) => string) => void;

export function useSpeechControls(key: string | undefined, write: SpeechDraft | undefined,
  target: RefObject<HTMLTextAreaElement>, disabled?: boolean, face?: string) {
  const speech = useMemo(() => Speech.forDraft(key ?? "", face), [key, face]);
  const view = useSyncExternalStore(speech.subscribe, speech.snapshot);
  const { kind, message, detail, retry } = view;
  const mic = useRef<HTMLButtonElement>(null);
  const first = useRef<HTMLButtonElement>(null);
  const active = kind === "recording" || kind === "permission" || kind === "working";
  const enabled = !!key && !!write;
  const latest = useRef(write);
  useLayoutEffect(() => { latest.current = write; });
  useLayoutEffect(() => {
    if (!enabled) return;
    speech.receive = words => {
      latest.current?.(before => appendWords(before, words));
      requestAnimationFrame(() => {
        const box = target.current;
        if (!speech.receive || !box) return;
        box.focus();
        box.setSelectionRange(box.value.length, box.value.length);
      });
    };
    const onHide = () => {
      if (["recording", "permission"].includes(speech.snapshot().kind)) speech.cancel();
    };
    window.addEventListener("pagehide", onHide);
    return () => {
      window.removeEventListener("pagehide", onHide);
      speech.leave();
    };
  }, [enabled, speech, target]);

  const cancel = () => {
    speech.cancel();
    requestAnimationFrame(() => (mic.current ?? target.current)?.focus());
  };
  useLayoutEffect(() => {
    if (!enabled) return;
    if (document.activeElement === mic.current || document.activeElement === document.body)
      first.current?.focus({ preventScroll: true });
  }, [kind, enabled, speech]);
  useLayer(cancel, { active: enabled && active, escapeOnly: true });

  if (!enabled) return {};
  const offer = kind === "offer";
  const busy = kind === "progress" || kind === "busy";
  return {
    status: <span className="sr-only" role="status" aria-atomic="true">{message} {offer && detail}</span>,
    card: !active && kind !== "idle" && <div className="speech-card">
      <strong>{message}</strong>
      {detail && <p>{detail}</p>}
      {!busy && <div>
        {(offer || retry) && <button ref={first} type="button" className="btn primary" onClick={offer ? speech.download : retry}>
          {offer ? "Download" : "Try again"}
        </button>}
        <button ref={offer || retry ? undefined : first} type="button" className="btn" onClick={cancel}>
          {offer ? "Not now" : retry ? "Cancel" : "Got it"}
        </button>
      </div>}
    </div>,
    bar: active && <div className="speech-bar">
      <button ref={first} type="button" className="go-btn speech-icon" onClick={cancel} aria-label="Cancel" title="Cancel"><CloseIcon size={20} /></button>
      {kind === "recording" ? <>
        <Wave speech={speech} />
        <Clock />
        <button type="button" className="go-btn send ready" aria-label="Stop and turn into text" title="Stop and turn into text"
          onClick={speech.stop}><CheckIcon size={20} /></button>
      </> : <span>{message}</span>}
    </div>,
    button: (guarded: () => boolean) => <button type="button" ref={mic} className="go-btn speech-icon" aria-label="Speak your message" title="Speak your message"
      disabled={disabled || busy || offer || !!retry} onClick={() => !guarded() && speech.tap()}>
      <svg width="20" height="20" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" aria-hidden="true">
        <rect x="6" y="1.8" width="4" height="7.4" rx="2" /><path d="M3.6 7.4a4.4 4.4 0 0 0 8.8 0M8 11.8v2.4" />
      </svg>
    </button>,
  };
}
