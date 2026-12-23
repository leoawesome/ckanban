import { alertsMateWords } from "../helper/alertsMateText";
import { rememberAlertControl, useAlertReturn } from "./useAlertReturn";
import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import { MESSAGES_HASH, alertMeta, alertTarget, handledWord, isSignInCard, hashMoved, helperApi, messageHash, setUnread, useHelper, waitedFor, whenLine } from "../helper/helper";
import type { AlertCard, AlertsView, HandledAlert } from "../../lib/api";
import { CheckIcon } from "../../components/icons";
import { AlertsMateFace } from "../helper/AlertsMate";
import { PushHint } from "../helper/PushHint";
import { HelperStatusLine } from "./Messages";
import { openFromInbox, openFromList } from "./msgNav";
import { keptLayers } from "../../app/backEntry";
import { hashFor } from "../../app/hash";
import { useNow } from "../../hooks/useNow";
import { usePhone } from "../../hooks/usePhone";
import { toast } from "../../components/toast";
import { useCardSignIn, useSignInActions } from "./signInAlert";
import { CardMenu } from "./AlertMenu";
import { soloAction } from "./soloAlert";

// Mark only an actual trip from the list. A fresh alert URL has no list underneath.
function openListTicket(id: string, href: string) {
  rememberAlertControl(id);
  const from = location.href;
  history.pushState({ ckTicketFrom: "list" }, "", href);
  hashMoved(from);
}

const ticketHash = (board: string, ticketId: string) => hashFor(board, ticketId);

/**
 * A message's full page on a new history entry, so Back returns to Alerts (or, from the phone's Inbox tab, to the
 * Inbox: its page says "‹ Inbox").
 */
function openDetails(id: string, fromInbox = false) {
  const from = location.href;
  if (fromInbox) openFromInbox(history, id);
  else openFromList(history, id);
  hashMoved(from);
}

/**
 * The alerts list from the server: reloads on messages.updated and on each new urgent alert or reminder (the
 * `messagesRev` of helper.ts), and keeps the bell's count in step. Shared by the Alerts page and the Inbox with its badges (App.tsx).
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
      setUnread(r.open);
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
 * The urgent alerts still waiting, one card each (the desktop bell's popover draws them under its header; the Inbox
 * draws `WaitingCard` itself). `onNavigate` runs after Open ticket or Details moved to another page (the popover closes).
 */
export function AlertCards({ cards, onDone, onNavigate }: { cards: AlertCard[]; onDone: () => void; onNavigate?: () => void }) {
  const now = useNow();
  return <>{cards.map((c) => <WaitingCard key={c.id} card={c} now={now} onDone={onDone} fromInbox={false} onNavigate={onNavigate} />)}</>;
}

/** No urgent alert waits: the Alerts page's and the bell popover's empty state. */
export function AlertsEmpty() {
  return (
    <div className="alerts-empty" role="status">
      <span className="alerts-empty-ic" aria-hidden><CheckIcon size={20} /></span>
      <b>Nothing urgent waits on you</b>
      <span>When a customer waits too long or something breaks, it shows here and on your phone.</span>
    </div>
  );
}

/**
 * #/~messages: the urgent alerts still waiting on the user (one card per alert, its reminders folded in), then the ones
 * handled in the last 7 days. Reloads on messages.updated and on each new urgent alert or reminder (the helper store's
 * messagesRev), so a card moves to Handled within seconds when its ticket is opened elsewhere.
 */
export function AlertsPage({ onBack, onSetupPush, backText = "Board" }: { onBack: () => void; onSetupPush: () => void; backText?: string }) {
  const { status } = useHelper();
  const phone = usePhone();
  const now = useNow();
  const { view, error, load } = useAlertsView();
  useAlertReturn(!!view || !!error);

  const waiting = view?.waiting ?? [];
  const handled = view?.handled ?? [];
  return (
    <main className="messages-page alerts-page">
      <div className="messages-top">
        <button className="link-btn msg-back" onClick={onBack}>‹ {backText}</button>
        <h2>Alerts</h2>
        <span />
      </div>
      <div className="messages-body">
        <HelperStatusLine status={status} bare />
        {error && <div className="form-error" role="alert">{error}</div>}
        {!view && !error && <div className="muted small" role="status"><span className="spinner" /> Loading…</div>}
        {view && (waiting.length ? (
          <section className="alerts-sec" aria-label={`Waiting on you, ${waiting.length}`}>
            <h3 className="alerts-head">Waiting on you · {waiting.length}</h3>
            <AlertCards cards={waiting} onDone={load} />
          </section>
        ) : <AlertsEmpty />)}
        {phone && <PushHint onSetup={onSetupPush} />}
        {handled.length > 0 && (
          <section className="alerts-sec">
            <h3 className="alerts-head">Handled · last 7 days</h3>
            <div className="msg-card alerts-done">
              {handled.map((h) => <HandledRow key={`${h.id}/${h.key ?? ""}`} row={h} now={now} />)}
            </div>
          </section>
        )}
        {view && <p className="alerts-foot">Only urgent things show here. An alert clears itself when you open its ticket, carry on after signing in, tap Stop reminders, or the ticket stops waiting.</p>}
      </div>
    </main>
  );
}

/**
 * One alert still waiting: its full text, board, how long it waited (red) and reminders; Open ticket and ⋯ (Stop
 * reminders, Not urgent, Details). An alert about no ticket has its own way out as its main button ("Browser logged out":
 * Sign in; an automation: Open automation), or Stop reminders when it has none (practice, older alerts). A sign-in alert names its task and has Open task and Sign in (I'm signed in
 * while the window is open, after which the server moves it to Handled).
 */
export function WaitingCard({ card: c, now, onDone, fromInbox, onNavigate, inbox }: { card: AlertCard; now: number; onDone: () => void; fromInbox: boolean; onNavigate?: () => void; inbox?: InboxExtra }) {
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
      setUnread(r.unread);
      toast(r.text, { tone: "ok" });
      onDone();
    } catch (e) {
      toast((e as Error).message, { tone: "error" });
      setBusy(null);
    }
  };
  // Opening the ticket marks it seen (the ticket view), which clears the alert; ?read= marks the message read.
  const phone = usePhone();
  const open = () => {
    // Several tickets, or its one ticket is gone: Details lists what it was about.
    if (several || !c.board || !c.ticketId) openDetails(c.id, fromInbox);
    else {
      const href = alertTarget(c, ticketHash, { read: true });
      if (location.hash === MESSAGES_HASH) openListTicket(c.id, href);
      else if (fromInbox && phone) {
        const from = location.href;
        history.pushState({ ckTicketFrom: "inbox", ckLayers: keptLayers(history.state) }, "", href);
        hashMoved(from);
      } else location.hash = href;
    }
    onNavigate?.();
  };
  const details = () => { openDetails(c.id, fromInbox); onNavigate?.(); };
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
            <button className={`btn${sign.gone ? " primary alert-open" : ""}`} data-alert-control={c.id} onClick={open}>Open task</button>
            {!sign.gone && <button className={`btn${sign.primary ? " primary" : ""} alert-open`} disabled={off || sign.off || !signIn} onClick={() => void sign.act()}>{sign.label}</button>}
          </>
        ) : fix ? (
          <button className="btn primary alert-open" disabled={off} onClick={() => { fix.run(); onNavigate?.(); }}>{fix.label}</button>
        ) : solo ? (
          <button className="btn primary alert-open" disabled={off} onClick={() => void stop("got-it")}>{busy === "got-it" ? "Stopping…" : "Stop reminders"}</button>
        ) : (
          <button className="btn primary alert-open" data-alert-control={c.id} onClick={open}>{several ? "Open tickets" : "Open ticket"}</button>
        )}
        <CardMenu disabled={off} onStop={solo && !fix ? undefined : () => void stop("got-it")} onNotUrgent={() => void stop("not-urgent")} onDetails={details}
          onDone={inbox?.onDone} onSnooze={inbox?.onSnooze} />
      </div>
    </article>
  );
}

/** A handled alert: its text and "You tapped Stop reminders · Fri 15:31"; a tap opens its ticket (Details when there is none). */
function HandledRow({ row: h, now }: { row: HandledAlert; now: number }) {
  const href = alertTarget(h, ticketHash, { removed: h.how === "removed" });
  const details = href === messageHash(h.id);
  const sub = `${handledWord(h.how, h.practice)} · ${whenLine(h.at, now)}`;
  const onClick = (e: ReactMouseEvent) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
    e.preventDefault();
    if (!details) return openListTicket(h.id, href);
    openDetails(h.id);
  };
  return (
    <a href={href} data-alert-control={h.id} className="alert-row" onClick={onClick} aria-label={`${h.oneLine}. ${sub}`}>
      <span className="alert-row-ic" aria-hidden><CheckIcon size={12} /></span>
      <span className="alert-row-mid">
        <span className="alert-row-t">{h.practice && <span className="msg-badge b-urgent alert-practice">Practice</span>}{h.oneLine}</span>
        <span className="alert-row-s">{sub}</span>
      </span>
    </a>
  );
}
