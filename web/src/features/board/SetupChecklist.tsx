import { useEffect, useState } from "react";
import { api, onReconnect, subscribe } from "../../lib/api";
import { CheckIcon, CloseIcon } from "../../components/icons";
import { ClaudeSignInSheet } from "../claudeSignin/ClaudeSignInSheet";
import { setupHiddenKey, setupProgress, setupSteps, type SetupStepId } from "./setupSteps";

/** How often the open checklist checks again for steps done elsewhere (a phone visit, a push sign-up). */
const RECHECK_MS = 60_000;

function readHidden(slug: string): boolean {
  try { return localStorage.getItem(setupHiddenKey(slug)) === "1"; } catch { return false; }
}
function saveHidden(slug: string) {
  try { localStorage.setItem(setupHiddenKey(slug), "1"); } catch {}
}

/**
 * "Get started": a card at the top of Backlog on a new board (App decides which boards: setupSteps.boardIsNew).
 * Each step ticks itself from what the board knows; an open step's "Do it" opens the window that does it. ✕ hides it
 * on this device for good, and it goes away by itself once every step is done.
 */
export function SetupChecklist({ slug, ranTicket, onNewTicket, onAlerts, onPhone }: {
  slug: string;
  /** A ticket of this board has finished a run. */
  ranTicket: boolean;
  onNewTicket: () => void;
  onAlerts: () => void;
  onPhone: () => void;
}) {
  const [hidden, setHidden] = useState(() => readHidden(slug));
  useEffect(() => setHidden(readHidden(slug)), [slug]);
  const [signedIn, setSignedIn] = useState<boolean | null>(null);
  const [phoneAlerts, setPhoneAlerts] = useState<boolean | null>(null);
  const [phoneOpened, setPhoneOpened] = useState<boolean | null>(null);
  const [signIn, setSignIn] = useState(false);

  useEffect(() => {
    if (hidden) return;
    let alive = true;
    const load = () => {
      api.claudeSignIn().then((s) => { if (alive) setSignedIn(s.status.loggedIn === true); }).catch(() => {});
      api.notify().then((n) => { if (alive) setPhoneAlerts(n.phoneReady); }).catch(() => {});
      // Opened from a phone: this page is a phone visit, or either way in (Tailscale, Cloudflare) has had one.
      Promise.all([api.remote(), api.cfRemote().catch(() => null)]).then(([r, cf]) => {
        if (alive) setPhoneOpened(!r.local || !!r.lastVisit || !!cf?.lastVisit);
      }).catch(() => {});
    };
    load();
    const offReconnect = onReconnect(load);
    const off = subscribe((e) => { if (e.type === "claude-signin.updated") setSignedIn(e.state.status.loggedIn === true); });
    const onFocus = () => { if (document.visibilityState === "visible") load(); };
    document.addEventListener("visibilitychange", onFocus);
    window.addEventListener("focus", onFocus);
    const timer = setInterval(onFocus, RECHECK_MS);
    return () => {
      alive = false;
      off();
      offReconnect();
      document.removeEventListener("visibilitychange", onFocus);
      window.removeEventListener("focus", onFocus);
      clearInterval(timer);
    };
  }, [hidden]);

  const steps = setupSteps({ signedIn, folder: true, ranTicket, phoneAlerts, phoneOpened });
  const progress = steps ? setupProgress(steps) : null;
  // Finished: keep it gone on this device even if a step later reads as not done (a phone channel switched off).
  useEffect(() => { if (progress?.complete) { saveHidden(slug); setHidden(true); } }, [progress?.complete, slug]);

  const hide = () => { saveHidden(slug); setHidden(true); };
  const actions: Partial<Record<SetupStepId, () => void>> = {
    signin: () => setSignIn(true), ticket: onNewTicket, alerts: onAlerts, phone: onPhone,
  };

  if (hidden && !signIn) return null;
  return (
    <>
      {!hidden && steps && progress && (
        <div className="setup-card" role="listitem" aria-label="Get started">
          <div className="setup-head">
            <b className="setup-title">Get started</b>
            <span className="setup-count">{progress.done} of {progress.total}</span>
            <button className="icon-btn" aria-label="Hide the Get started list" title="Hide" onClick={hide}><CloseIcon size={14} /></button>
          </div>
          <div className="setup-bar" role="progressbar" aria-valuemin={0} aria-valuemax={progress.total} aria-valuenow={progress.done}
            aria-label={`${progress.done} of ${progress.total} steps done`}>
            <i style={{ width: `${(progress.done / progress.total) * 100}%` }} />
          </div>
          <ul className="setup-steps">
            {steps.map((s) => {
              const act = actions[s.id];
              return (
                <li key={s.id} className={s.done ? "done" : undefined}>
                  <span className="setup-dot" aria-hidden>{s.done && <CheckIcon size={12} />}</span>
                  <span className="setup-label">{s.label}<span className="sr-only">{s.done ? ", done" : ", not done yet"}</span></span>
                  {!s.done && act && <button className="btn small" onClick={act}>Do it</button>}
                </li>
              );
            })}
          </ul>
        </div>
      )}
      {signIn && <ClaudeSignInSheet onClose={() => setSignIn(false)} />}
    </>
  );
}
