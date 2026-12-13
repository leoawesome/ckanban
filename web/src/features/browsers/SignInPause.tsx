// A task waiting for the user to sign in to a site in a board browser (Ticket.signInPause): the banner on top of the
// ticket, the same card in its chat, and the chip on its board card. Its own file, apart from the ticket page's other
// banners, so other work on the ticket page doesn't clash with it.
import { useState } from "react";
import { api, type Ticket } from "../../lib/api";
import { GlobeIcon } from "../../components/icons";
import { useNow } from "../../hooks/useNow";
import { heldFor } from "../helper/Needs";

/** "Sign in to notion.so in “Everyday”": the one line the banner, the chat card and the notice share. */
export function signInLine(p: NonNullable<Ticket["signInPause"]>): string {
  return `Sign in to ${p.siteName} in “${p.browserName}”`;
}

/**
 * The banner (`place` "banner", on top of the ticket) or the chat card (`place` "chat"): what to do, Open window (the
 * board browser's own window at the sign-in page) and Done, carry on (the task reloads its page and goes on).
 */
export function SignInPauseBanner({ slug, ticket, onError, place = "banner" }: {
  slug: string; ticket: Ticket; onError: (msg: string) => void; place?: "banner" | "chat";
}) {
  useNow();
  const p = ticket.signInPause;
  const [busy, setBusy] = useState<"open" | "done" | null>(null);
  const [said, setSaid] = useState<string | null>(null);
  if (!p) return null;
  const open = async () => {
    setBusy("open");
    try {
      setSaid((await api.signInPauseOpen(p.browser, slug, ticket.id)).message);
    } catch (e: any) {
      onError(e.message);
    } finally {
      setBusy(null);
    }
  };
  const done = async () => {
    setBusy("done");
    try {
      await api.signInPauseDone(p.browser, slug, ticket.id);
    } catch (e: any) {
      onError(e.message);
    } finally {
      setBusy(null);
    }
  };
  const site = p.siteName;
  return (
    <section className={`sign-in-pause sip-${place}`} aria-label={signInLine(p)}>
      <div className="sip-head">
        <GlobeIcon size={16} strokeWidth={1.8} aria-hidden="true" />
        <strong>{signInLine(p)}</strong>
      </div>
      {place === "banner" ? (
        <p className="sip-text">The task reached {site}'s sign-in page and stopped. Sign in once in that browser's window, then let it carry on.</p>
      ) : (
        <p className="sip-text">The task waits here until you sign in to {site}.</p>
      )}
      <div className="sip-actions">
        <button className="btn primary" disabled={!!busy} onClick={open}>{busy === "open" ? "Opening…" : "Open window"}</button>
        <button className="btn" disabled={!!busy} onClick={done}>{busy === "done" ? "Carrying on…" : "Done, carry on"}</button>
      </div>
      <div className="sip-meta">Waiting {heldFor(p.since)} · the task stops by itself after 30 min</div>
      {/* What Open window did ("The window is open on this Mac."), read out once. */}
      <div className="sip-said" role="status">{said}</div>
    </section>
  );
}

/** The board card's chip while the task waits for a sign-in. */
export function SignInPauseChip({ ticket }: { ticket: Ticket }) {
  const p = ticket.signInPause;
  if (!p) return null;
  return (
    <span className="res-chip wait" title={`${signInLine(p)}: the task waits for you`}>
      <GlobeIcon size={12} strokeWidth={1.7} aria-hidden="true" /> Sign in to {p.siteName}
    </span>
  );
}
