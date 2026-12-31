import { DeletedMark } from "../../components/DeletedMark";
import { alertsMateWords } from "../helper/alertsMateText";
import { useCallback, useEffect, useRef, useState } from "react";
import { alertMeta, alertSays, alertTarget, hashMoved, helperApi, isSignInCard, useHelper, waitedFor } from "../helper/helper";
import type { AlertCard, AlertsView } from "../../lib/api";
import { AlertsMateFace } from "../helper/AlertsMate";
import { openFromInbox } from "./msgNav";
import { keptLayers } from "../../app/backEntry";
import { hashFor } from "../../app/hash";
import { INBOX_GAP_MS, INBOX_SAFETY_MS } from "../../app/appState";
import { usePhone } from "../../hooks/usePhone";
import { toast } from "../../components/toast";
import { useCardSignIn, useSignInActions } from "./signInAlert";
import { CardMenu } from "./AlertMenu";
import type { SnoozeLength } from "../../lib/snooze";
import { soloAction } from "./soloAlert";

/**
 * The alerts list from the server: reloads on messages.updated and on each new urgent alert or reminder (the
 * `messagesRev` of helper.ts), for the Inbox and its badges (App.tsx). A failed load is tried once more after 3 seconds,
 * then with the slow reload while the page is shown, or by the Inbox's Retry (as the tickets in useInbox.ts).
 */
export function useAlertsView() {
  const { messagesRev } = useHelper();
  const [view, setView] = useState<AlertsView | null>(null);
  const [state, setState] = useState<"loading" | "ready" | "failed" | "retrying">("loading");
  // Requests that come back after a newer one are dropped.
  const gen = useRef(0);
  const pending = useRef(false);
  const asked = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const request = useCallback(function request(autoRetry: boolean) {
    if (timer.current) clearTimeout(timer.current);
    const g = ++gen.current;
    pending.current = true;
    asked.current = Date.now();
    setState((s) => (s === "failed" ? "retrying" : s));
    helperApi.alerts().then((r) => {
      if (g !== gen.current) return;
      pending.current = false;
      setView(r);
      setState("ready");
    }, () => {
      if (g !== gen.current) return;
      pending.current = false;
      setState("failed");
      if (autoRetry) timer.current = setTimeout(() => request(false), 3000);
    });
  }, []);
  const load = useCallback(() => request(true), [request]);
  const retry = useCallback(() => { if (!pending.current) request(false); }, [request]);
  useEffect(load, [load, messagesRev]);
  useEffect(() => () => {
    gen.current++;
    if (timer.current) clearTimeout(timer.current);
  }, []);
  // Coming back to the page asks too, at most every INBOX_GAP_MS.
  useEffect(() => {
    const again = () => { if (document.visibilityState === "visible" && Date.now() - asked.current >= INBOX_GAP_MS) retry(); };
    const slow = setInterval(again, INBOX_SAFETY_MS);
    document.addEventListener("visibilitychange", again);
    return () => { clearInterval(slow); document.removeEventListener("visibilitychange", again); };
  }, [retry]);
  return { view, state, load, retry };
}

/** What the Inbox adds to an urgent card, which stands for its ticket's row there. */
export interface InboxExtra {
  /** What the ticket asks or its last reply said, what to try or why it is blocked. Left out when the alert says it. */
  ask?: string;
  /** At most two lines of it on a phone (briefAsk in Inbox.tsx). */
  brief?: boolean;
  /** It is only what the last reply said, so muted (saidAsk in Inbox.tsx). */
  said?: boolean;
  /** "Told your phone 0:56, next reminder 1:26", in place of "reminded once". */
  told?: string;
  /** In the card's ⋯, only while the ticket itself waits. */
  onDone?: () => void;
  /** Without a length: a day. */
  onSnooze?: (len?: SnoozeLength) => void;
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
  const ask = inbox?.ask && !alertSays(c.oneLine, inbox.ask) ? inbox.ask : undefined;
  return (
    <article className={`alert-card${c.practice ? " practice" : ""}${signInCard ? " signin" : ""}`}>
      <span className="alert-ic" aria-hidden>!</span>
      <div className="alert-main">
        {c.practice && <span className="msg-badge b-urgent alert-practice">Practice</span>}
        <p className="alert-text">{c.oneLine}</p>
        {ask && <p className={`alert-ask${inbox!.brief ? " brief" : ""}${inbox!.said ? " said" : ""}`} title={ask}>{ask}</p>}
        <p className="alert-meta">
          {c.by && <span className="msg-by"><AlertsMateFace name={c.by.name} size={16} />{alertsMateWords(c.by).who}<DeletedMark who={c.by.name} /> · </span>}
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
