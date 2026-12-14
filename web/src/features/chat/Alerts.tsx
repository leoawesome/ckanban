import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import { alertMeta, alertTarget, handledWord, hashMoved, helperApi, messageHash, setUnread, useHelper, waitedFor, whenLine } from "../helper/helper";
import type { AlertCard, AlertsView, HandledAlert } from "../../lib/api";
import { CheckIcon, MoreIcon } from "../../components/icons";
import { MenuSheet } from "../../components/MenuSheet";
import { PushHint } from "../helper/PushHint";
import { HelperStatusLine } from "./Messages";
import { openFromInbox, openFromList } from "./msgNav";
import { hashFor } from "../../app/hash";
import { useLayer } from "../../lib/layers";
import { useNow } from "../../hooks/useNow";
import { usePhone } from "../../hooks/usePhone";
import { toast } from "../../components/toast";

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
 * The alerts list from the server: reloads on messages.updated and on each new urgent alert or reminder (the helper
 * store's messagesRev), and keeps the bell's count in step. Shared by the Alerts page and the phone's Inbox tab.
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

/**
 * The urgent alerts still waiting, one card each (the phone's Inbox tab draws them above its tickets, the desktop bell's
 * popover under its header). `onNavigate` runs after Open ticket or Details moved to another page (the popover closes).
 */
export function AlertCards({ cards, onDone, fromInbox = false, onNavigate }: { cards: AlertCard[]; onDone: () => void; fromInbox?: boolean; onNavigate?: () => void }) {
  const now = useNow();
  return <>{cards.map((c) => <WaitingCard key={c.id} card={c} now={now} onDone={onDone} fromInbox={fromInbox} onNavigate={onNavigate} />)}</>;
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
        {view && <p className="alerts-foot">Only urgent things show here. An alert clears itself when you open its ticket, tap Got it, or the ticket stops waiting.</p>}
      </div>
    </main>
  );
}

/**
 * One alert still waiting: its full text, board, how long it waited (red) and reminders; Open ticket, Got it, ⋯. An
 * alert about no ticket (practice, "Browser logged out") has Got it as its main button and no board in its line.
 */
function WaitingCard({ card: c, now, onDone, fromInbox, onNavigate }: { card: AlertCard; now: number; onDone: () => void; fromInbox: boolean; onNavigate?: () => void }) {
  const [busy, setBusy] = useState<"got-it" | "not-urgent" | null>(null);
  const { where, reminded } = alertMeta(c);
  // About no ticket: a practice alert, or one like "Browser logged out". Got it is its main button, no Open.
  const solo = !!c.practice || c.tickets === 0;
  const several = c.tickets > 1;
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
  const open = () => {
    // Several tickets, or its one ticket is gone: Details lists what it was about.
    if (several || !c.board || !c.ticketId) openDetails(c.id, fromInbox);
    else location.hash = alertTarget(c, ticketHash, { read: true });
    onNavigate?.();
  };
  const waited = `waiting ${waitedFor(c.at, now)}`;
  return (
    <article className={`alert-card${c.practice ? " practice" : ""}`}>
      <span className="alert-ic" aria-hidden>!</span>
      <div className="alert-main">
        {c.practice && <span className="msg-badge b-urgent alert-practice">Practice</span>}
        <p className="alert-text">{c.oneLine}</p>
        <p className="alert-meta">
          {where && <>{where} · </>}
          <span className="alert-wait">{waited}</span>
          {reminded && <> · {reminded}</>}
        </p>
      </div>
      <div className="alert-acts">
        {!solo && <button className="btn primary alert-open" onClick={open}>{several ? "Open tickets" : "Open ticket"}</button>}
        <button className={`btn${solo ? " primary alert-open" : ""}`} disabled={!!busy} onClick={() => void stop("got-it")}>{busy === "got-it" ? "Stopping…" : "Got it"}</button>
        <CardMenu disabled={!!busy} onNotUrgent={() => void stop("not-urgent")} onDetails={() => { openDetails(c.id, fromInbox); onNavigate?.(); }} />
      </div>
    </article>
  );
}

/** The card's ⋯: Not urgent and Details (a bottom sheet on a phone). */
function CardMenu({ disabled, onNotUrgent, onDetails }: { disabled: boolean; onNotUrgent: () => void; onDetails: () => void }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  useLayer(() => {
    setOpen(false);
    button.current?.focus();
  }, { active: open });
  useEffect(() => {
    if (!open) return;
    requestAnimationFrame(() => menu.current?.querySelector<HTMLButtonElement>("[role=menuitem]")?.focus());
    const onDown = (e: MouseEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);
  const pick = (f: () => void) => () => { setOpen(false); f(); };
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const list = [...(menu.current?.querySelectorAll<HTMLButtonElement>("[role=menuitem]") ?? [])];
    const at = list.indexOf(document.activeElement as HTMLButtonElement);
    list[(at + (e.key === "ArrowDown" ? 1 : -1) + list.length) % list.length]?.focus();
  };
  return (
    <div className="alert-more" ref={root}>
      <button ref={button} className="btn alert-more-btn" aria-label="More for this alert" aria-haspopup="menu" aria-expanded={open} disabled={disabled}
        onClick={() => setOpen((v) => !v)}>
        <MoreIcon size={16} />
      </button>
      {open && (
        <MenuSheet onClose={() => setOpen(false)}>
          <div className="inbox-menu alert-menu" role="menu" ref={menu} onKeyDown={onKey}>
            <button role="menuitem" className="menu-item" onClick={pick(onNotUrgent)}><span className="menu-label">Not urgent</span></button>
            <button role="menuitem" className="menu-item" onClick={pick(onDetails)}><span className="menu-label">Details</span></button>
          </div>
        </MenuSheet>
      )}
    </div>
  );
}

/** A handled alert: its text and "You tapped Got it · Fri 15:31"; a tap opens its ticket (Details when there is none). */
function HandledRow({ row: h, now }: { row: HandledAlert; now: number }) {
  const href = alertTarget(h, ticketHash, { removed: h.how === "removed" });
  const details = href === messageHash(h.id);
  const sub = `${handledWord(h.how, h.practice)} · ${whenLine(h.at, now)}`;
  const onClick = (e: ReactMouseEvent) => {
    if (!details || e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
    e.preventDefault();
    openDetails(h.id);
  };
  return (
    <a href={href} className="alert-row" onClick={onClick} aria-label={`${h.oneLine}. ${sub}`}>
      <span className="alert-row-ic" aria-hidden><CheckIcon size={12} /></span>
      <span className="alert-row-mid">
        <span className="alert-row-t">{h.practice && <span className="msg-badge b-urgent alert-practice">Practice</span>}{h.oneLine}</span>
        <span className="alert-row-s">{sub}</span>
      </span>
    </a>
  );
}
