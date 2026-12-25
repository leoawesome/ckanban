import { alertsMateWords } from "../helper/alertsMateText";
import { useEffect, useRef, useState } from "react";
import { alertMeta, alertTarget, hashMoved, helperApi, isSignInCard, useHelper, waitedFor } from "../helper/helper";
import type { AlertCard, AlertsView } from "../../lib/api";
import { AlertsMateFace } from "../helper/AlertsMate";
import { openFromInbox } from "./msgNav";
import { keptLayers } from "../../app/backEntry";
import { hashFor } from "../../app/hash";
import { usePhone } from "../../hooks/usePhone";
import { toast } from "../../components/toast";
import { useCardSignIn, useSignInActions } from "./signInAlert";
import { CardMenu } from "./AlertMenu";
import { soloAction } from "./soloAlert";

/**
 * The alerts list from the server: reloads on messages.updated and on each new urgent alert or reminder (the
 * `messagesRev` of helper.ts), for the Inbox and its badges (App.tsx).
 */
export function useAlertsView() {
  const { messagesRev } = useHelper();
  const [view, setView] = useState<AlertsView | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Requests that come back after a newer one are dropped.
  const gen = useRef(0);
  const load = () => {
    const g = ++gen.current;
    helperApi.alerts().then((r) => {
      if (g !== gen.current) return;
      setView(r);
      setError(null);
    }, (e) => g === gen.current && setError((e as Error).message));
  };
  useEffect(load, [messagesRev]);
  return { view, error, load };
}

/** What the Inbox adds to an urgent card, which stands for its ticket's row there. */
export interface InboxExtra {
  /** What the ticket's last reply asks or said, what to try or why it is blocked. */
  ask?: string;
  /** At most two lines of it on a phone (briefAsk in Inbox.tsx). */
  brief?: boolean;
  /** It is only what the last reply said, so muted (saidAsk in Inbox.tsx). */
  said?: boolean;
  /** "Told your phone 0:56, next reminder 1:26", in place of "reminded once". */
  told?: string;
  /** In the card's ⋯, only while the ticket itself waits. */
  onDone?: () => void;
  onSnooze?: () => void;
}

/**
 * One alert still waiting: its full text, board, how long it waited (red) and reminders; Open ticket and ⋯ (Stop
 * reminders, Not urgent, Details). An alert about no ticket has its own way out as its main button ("Browser logged out":
 * Sign in; an automation: Open automation), or Stop reminders when it has none (practice, older alerts). A sign-in alert names its task and has Open task and Sign in (I'm signed in
 * while the window is open, after which it leaves the Inbox).
 */
export function WaitingCard({ card: c, now, onDone, inbox }: { card: AlertCard; now: number; onDone: () => void; inbox?: InboxExtra }) {
  const [busy, setBusy] = useState<"got-it" | "not-urgent" | null>(null);
  const { where, reminded } = alertMeta(c);
  // About no ticket: a practice alert, or one like "Browser logged out".
  const solo = !!c.practice || c.tickets === 0;
  const fix = solo ? soloAction(c) : null;
  const several = c.tickets > 1;
  const signInCard = !solo && !several && isSignInCard(c);
  const signIn = useCardSignIn(c, signInCard);
  const sign = useSignInActions(signIn, c.board, c.ticketId, onDone);
  const stop = async (how: "got-it" | "not-urgent") => {
    if (busy) return;
    setBusy(how);
    try {
      const r = await helperApi.stop(c.id, how, c.key);
      toast(r.text, { tone: "ok" });
      onDone();
    } catch (e) {
      toast((e as Error).message, { tone: "error" });
      setBusy(null);
    }
  };
  // Opening the ticket marks it seen (the ticket view), which clears the alert; ?read= marks the message read.
  const phone = usePhone();
  const details = () => {
    const from = location.href;
    openFromInbox(history, c.id);
    hashMoved(from);
  };
  const open = () => {
    // Several tickets: Details lists them.
    if (several || !c.board || !c.ticketId) return details();
    // On an entry over the Inbox, which stays open under it: Back and the ticket's close return there.
    const from = location.href;
    const depth = (history.state as { ckDepth?: number } | null)?.ckDepth ?? 0;
    history.pushState({
      ckTicketFrom: "inbox", ckLayers: keptLayers(history.state), ...(phone ? {} : { ckDepth: depth + 1, ckBoard: c.board }),
    }, "", alertTarget(c, hashFor));
    hashMoved(from);
  };
  const waited = `waiting ${waitedFor(c.at, now)}`;
  const off = !!busy || !!sign.busy;
  return (
    <article className={`alert-card${c.practice ? " practice" : ""}${signInCard ? " signin" : ""}`}>
      <span className="alert-ic" aria-hidden>!</span>
      <div className="alert-main">
        {c.practice && <span className="msg-badge b-urgent alert-practice">Practice</span>}
        <p className="alert-text">{c.oneLine}</p>
        {inbox?.ask && <p className={`alert-ask${inbox.brief ? " brief" : ""}${inbox.said ? " said" : ""}`} title={inbox.ask}>{inbox.ask}</p>}
        <p className="alert-meta">
          {c.by && <span className="msg-by"><AlertsMateFace name={c.by.name} size={16} />{alertsMateWords(c.by).who} · </span>}
          {where && <>{where} · </>}
          <span className="alert-wait">{waited}</span>
          {inbox?.told ? <> · {inbox.told}</> : reminded && <> · {reminded}</>}
        </p>
        {signInCard && c.title && <p className="alert-task"><span>Task:</span> {c.title}</p>}
        {sign.words && !sign.gone && <p className="alert-task" role="status"><b>{sign.words.title}.</b> {sign.words.text}</p>}
        {(sign.gone ?? sign.failed) && <p className="alert-gone" role="alert">{sign.gone ?? sign.failed}</p>}
      </div>
      <div className="alert-acts">
        {signInCard ? (
          <>
            <button className={`btn${sign.gone ? " primary alert-open" : ""}`} onClick={open}>Open task</button>
            {!sign.gone && <button className={`btn${sign.primary ? " primary" : ""} alert-open`} disabled={off || sign.off || !signIn} onClick={() => void sign.act()}>{sign.label}</button>}
          </>
        ) : fix ? (
          <button className="btn primary alert-open" disabled={off} onClick={fix.run}>{fix.label}</button>
        ) : solo ? (
          <button className="btn primary alert-open" disabled={off} onClick={() => void stop("got-it")}>{busy === "got-it" ? "Stopping…" : "Stop reminders"}</button>
        ) : (
          <button className="btn primary alert-open" onClick={open}>{several ? "Open tickets" : "Open ticket"}</button>
        )}
        <CardMenu disabled={off} onStop={solo && !fix ? undefined : () => void stop("got-it")} onNotUrgent={() => void stop("not-urgent")} onDetails={details}
          onDone={inbox?.onDone} onSnooze={inbox?.onSnooze} />
      </div>
    </article>
  );
}
