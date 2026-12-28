// A task waiting for the user to sign in to a site in a board browser (Ticket.signInPause): the banner on top of the
// ticket, the same card in its chat, the buttons an alert shows, and the chip on its board card. Its own file, apart
// from the ticket page's other banners, so other work on the ticket page doesn't clash with it.
import { useEffect, useRef, useState } from "react";
import { api, type Ticket } from "../../lib/api";
import { GlobeIcon } from "../../components/icons";
import { useNow } from "../../hooks/useNow";
import { usePhone } from "../../hooks/usePhone";
import { machine } from "../../lib/host";
import { heldFor } from "../helper/Needs";
import { signInInApp } from "../webview/AppBrowser";
import { signInWords } from "./signInWords";

type Pause = NonNullable<Ticket["signInPause"]>;

/** How long "The task is carrying on" stays after the sign-in ended. */
const DONE_MS = 8000;

/**
 * The pause to show: the ticket's own, or for a moment after its window closed the last one, as done. A wait that ended
 * another way (its 30 minutes ran out, the run stopped) just goes.
 */
function useShownPause(ticket: Ticket): { pause: Pause | null; done: boolean } {
  const pause = ticket.signInPause ?? null;
  const last = useRef<Pause | null>(null);
  const [over, setOver] = useState<Pause | null>(null);
  const running = ticket.status === "in_progress";
  useEffect(() => {
    if (pause) {
      last.current = pause;
      setOver(null);
      return;
    }
    const was = last.current;
    last.current = null;
    if (!was || !running || (was.window !== "open" && was.window !== "closing") || Date.now() >= Date.parse(was.endsAt)) return;
    setOver(was);
    const t = setTimeout(() => setOver(null), DONE_MS);
    return () => clearTimeout(t);
  }, [pause, running]);
  return pause ? { pause, done: false } : { pause: running ? over : null, done: true };
}

/**
 * The banner (`place` "banner", on top of the ticket) or the chat card (`place` "chat"). One main button at a time: Sign in
 * (the sign-in window at the site's page), Open it now (or Cancel) while that window waits for a working task, I'm signed in while it is
 * open (closing the window does the same). Inside the app, Show the sign-in brings it back from another window.
 */
export function SignInPauseBanner({ slug, ticket, onError, place = "banner" }: {
  slug: string; ticket: Ticket; onError: (msg: string) => void; place?: "banner" | "chat";
}) {
  useNow();
  const phone = usePhone();
  const { pause: p, done } = useShownPause(ticket);
  const [busy, setBusy] = useState(false);
  if (!p) return null;
  const w = signInWords(p, machine(), heldFor(p.since), done);
  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      onError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className={`sign-in-pause sip-${place} sip-${w.tone}`} aria-label={w.title}>
      {/* Read out when the state changes; the waiting time below isn't. */}
      <div className="sip-words" role="status">
        <strong className="sip-title">{w.title}</strong>
        <p className="sip-text">{w.text}</p>
      </div>
      {w.stage !== "done" && (
        <div className="sip-actions">
          {w.stage === "queued"
            ? <>
              <button className="btn primary" disabled={busy} onClick={() => void act(() => api.openBoardBrowserWindowNow(p.browser))}>{busy ? "Opening…" : "Open it now"}</button>
              <button className="btn" disabled={busy} onClick={() => void act(() => api.cancelBoardBrowserWindow(p.browser))}>Cancel</button>
            </>
            : w.stage === "open" || w.stage === "closing"
              ? <>
                <button className="btn primary" disabled={busy || w.stage === "closing"} onClick={() => void act(() => api.signInPauseDone(p.browser, slug, ticket.id))}>{w.stage === "closing" ? "Carrying on…" : "I'm signed in"}</button>
                {p.windowInApp && w.stage === "open" && <button className="btn" disabled={busy} onClick={() => signInInApp({ ...p, inApp: true })}>Show the sign-in</button>}
              </>
              : <button className="btn primary" disabled={busy} onClick={() => { if (!signInInApp(p)) void act(() => api.signInPauseOpen(p.browser, slug, ticket.id)); }}>{busy ? "Opening…" : w.stage === "again" ? "Try again" : phone && !p.inApp ? `Sign in on the ${machine()}` : "Sign in"}</button>}
        </div>
      )}
      {w.meta && <div className="sip-meta">{w.meta}</div>}
    </section>
  );
}

/** The board card's chip while the task waits for a sign-in. */
export function SignInPauseChip({ ticket }: { ticket: Ticket }) {
  const p = ticket.signInPause;
  if (!p) return null;
  return (
    <span className="res-chip wait" title={`Sign in to ${p.siteName} in “${p.browserName}”: the task waits for you`}>
      <GlobeIcon size={12} strokeWidth={1.7} aria-hidden="true" /> Sign in to {p.siteName}
    </span>
  );
}
