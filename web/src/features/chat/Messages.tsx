import { rememberAlertControl, useAlertReturn } from "./useAlertReturn";
import { useEffect, useRef, useState } from "react";
import {
  alertExtra, anyItemOpen, asksNight, clock, dayLabel, helperApi, itemStateKey, itemStateLabel, levelLabel, levelTone, nightQuestion, openedLine, endedLine,
  asOpenedHistory, messageHash, rowsByBoard, setHelperStatus, setUnread, stillWaitingLine, tapWord, useHelper, userTrail, withoutLinks,
  type HelperStatus, type ItemState, type Message, type SummaryRow, type SummaryView,
} from "../helper/helper";
import { CheckIcon } from "../../components/icons";
import { backLabel } from "./msgNav";
import { useSwipeBack } from "../../lib/sheet";
import { useNow } from "../../hooks/useNow";
import { toast } from "../../components/toast";
import { machine } from "../../lib/host";
import { TicketText } from "../../components/TicketText";
import { CardMenu } from "./AlertMenu";
import { soloAction } from "./soloAlert";
import { useSignInActions } from "./signInAlert";
import { useAlertsMate, AlertsMateFace } from "../helper/AlertsMate";
import { watchLineBare, watchLineWithTotal, alertsMateWords } from "../helper/alertsMateText";

/**
 * Who watches the alerts, with its face: "@scout is watching, checked 2:41, nothing waits on you", red when it can't, and
 * "I can only reach you on this Mac" under it when no phone channel works (reach: show that part too).
 */
export function HelperStatusLine({ status, reach = true, compact, total, bare }: {
  status: HelperStatus | null; reach?: boolean; compact?: boolean;
  /** Leave out the helper's own count ("11 wait on you"): the Alerts page counts only urgent alerts. */
  bare?: boolean;
  /** What needs you on every board (the Inbox's count): said in place of the helper's own count, so the numbers match. */
  total?: number;
}) {
  if (!status) return null;
  const red = status.problem || status.paused;
  const raw = bare ? watchLineBare(status.line) : total === undefined ? status.line : watchLineWithTotal(status.line, total);
  const { name, Who } = alertsMateWords(status.by);
  const line = name && raw.startsWith(`@${name} `) ? Who + raw.slice(name.length + 1) : raw;
  return (
    <div className={`helper-status-wrap${compact ? " compact" : ""}`}>
      <div className={`helper-status${red ? " red" : status.on ? "" : " off"}`} role="status">
        <i aria-hidden />
        {status.on && <AlertsMateFace name={status.by?.name} size={20} />}
        <span>{line}</span>
      </div>
      {reach && status.on && status.onlyMac && (
        <div className="helper-status warn" role="status"><i aria-hidden /><span>I can only reach you on this {machine()}. Turn on a phone channel in Notifications.</span></div>
      )}
    </div>
  );
}

const TELL_HINT = "For lasting preferences it should always follow, not one-off requests.";

/** "Tell @scout": a line for "What @scout knows about you" (read at the next look). */
export function TellHelper({ hint = TELL_HINT, multiline, initial = "", onDraft }: { hint?: string; multiline?: boolean; initial?: string; onDraft?: (text: string) => void }) {
  const { who, Who } = useAlertsMate();
  const [text, setValue] = useState(initial);
  const setText = (value: string) => {
    setValue(value);
    onDraft?.(value);
  };
  const [busy, setBusy] = useState(false);
  const save = async () => {
    const t = text.trim();
    if (!t || busy) return;
    setBusy(true);
    try {
      await helperApi.addFeedback(t);
      setText("");
      toast(`Saved. ${Who} will remember this.`, { tone: "ok" });
    } catch (e) {
      toast((e as Error).message, { tone: "error" });
    } finally {
      setBusy(false);
    }
  };
  const placeholder = "For example: pricing questions are always urgent";
  return (
    <form className="msg-card tell-helper" onSubmit={(e) => { e.preventDefault(); void save(); }}>
      <div className="msg-ttl">Tell {who}</div>
      {hint && <div className="muted small">{hint}</div>}
      {multiline ? (
        <>
          <textarea rows={2} value={text} onChange={(e) => setText(e.target.value)} placeholder={placeholder} aria-label={`Tell ${who}`} maxLength={300} />
          <div><button className="btn small" disabled={!text.trim() || busy}>Save note</button></div>
        </>
      ) : (
        <div className="tell-row">
          <input type="text" value={text} onChange={(e) => setText(e.target.value)} placeholder="Type a note" aria-label={`Tell ${who}`} maxLength={300} />
          <button className="btn primary" disabled={!text.trim() || busy}>Add</button>
        </div>
      )}
    </form>
  );
}

/** Whether a message is on the Alerts page: urgent, a reminder, or a practice alert. */
const isAlertMessage = (m: Message) => m.level === "urgent" || m.level === "reminder" || !!m.practice;

/**
 * #/~messages/<id>: the full text in large type, why, each ticket with Open, what was sent where (the reminder trail),
 * a "Tell @scout" box and, on urgent ones, its buttons: Open ticket and ⋯ (Stop reminders, Not urgent) for an alert
 * about one ticket; ⋯ by the tickets' heading for one about several, whose tickets come before the reason; Sign in (I'm
 * signed in while its window is open), Open task and ⋯ for a sign-in alert; for one about no ticket Sign in or Open automation and ⋯, or Stop reminders and Not urgent with nothing else to tap. Opening the page only marks the message read.
 */
export function MessagePage({ id, draft, onBack, onOpenTicket }: { id: string; draft: React.MutableRefObject<{ id: string; text: string }>; onBack: (alert: boolean) => void; onOpenTicket: (board: string, ticketId: string) => void }) {
  const { status } = useHelper();
  const [m, setM] = useState<Message | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<"got-it" | "not-urgent" | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const now = useNow();
  // Swipe right to go back (phone).
  const pageRef = useRef<HTMLElement>(null);
  // Back goes to Alerts for an alert, to the board for any other message (a gone or loading one counts as an alert).
  useAlertReturn(!!m || !!error);
  const isAlert = !m || isAlertMessage(m);
  const back = () => onBack(isAlert);
  const swipe = useSwipeBack(pageRef, back);
  useEffect(() => {
    let live = true;
    setM(null);
    setError(null);
    setDone(null);
    helperApi.message(id).then(async (msg) => {
      if (!live) return;
      setM(msg);
      if (!msg.readAt) {
        const r = await helperApi.markRead(id).catch(() => null);
        // The bell comes from messages.updated: reading a message doesn't settle an alert.
        if (r && live) setM(r.message);
      }
    }, (e) => live && setError(/not found/i.test(e.message) ? "This message is gone: messages are kept for 30 days (the last 500), and what was kept quiet for 7 days (the last 200)." : e.message));
    return () => { live = false; };
  }, [id]);

  // A sign-in alert: its one item is the task waiting on the sign-in. After carry on the server settles it: reload.
  const signItem = m?.signIn && m.items.length === 1 ? m.items[0] : null;
  const sign = useSignInActions(m?.signIn ?? null, signItem?.board ?? null, signItem?.ticketId ?? null, () => {
    helperApi.message(id).then((msg) => setM(msg), () => {});
  });

  const stop = async (how: "got-it" | "not-urgent") => {
    if (busy) return;
    setBusy(how);
    try {
      const r = await helperApi.stop(id, how);
      setM(r.message);
      setUnread(r.unread);
      setDone(r.text);
      toast(r.text, { tone: "ok" });
    } catch (e) {
      toast((e as Error).message, { tone: "error" });
    } finally {
      setBusy(null);
    }
  };

  if (error) {
    return (
      <main className="messages-page message-page" ref={pageRef} {...swipe}>
        <div className="messages-top"><button className="link-btn msg-back" onClick={back}>{backLabel(history.state, isAlert)}</button><span /><span /></div>
        <div className="messages-body"><p className="muted">{error}</p></div>
      </main>
    );
  }
  if (!m) return <main className="messages-page"><div className="messages-body"><span className="spinner" /> Loading…</div></main>;

  // The morning's "Held overnight" line has its own card at the top.
  const raw = withoutLinks(m.text);
  const text = m.heldOvernight && raw.startsWith(m.heldOvernight) ? raw.slice(m.heldOvernight.length).trim() : raw;
  const alert = isAlertMessage(m);
  // Settled by the user opening the ticket: a green line in place of the alert's buttons, the reminder text as history.
  const opened = alert && !m.tapped ? openedLine(m) : null;
  const ended = alert && !m.tapped ? endedLine(m) : null;
  // About no ticket: what its main button does.
  const fix = !m.practice && !m.items.length ? soloAction(m) : null;
  const plain = text.startsWith(m.oneLine) ? text.slice(m.oneLine.length).trim() : text;
  const body = opened ? asOpenedHistory(plain) : plain;
  // An alert about tickets says each thing once: the title, the reason and the tickets stand in their own places.
  // "While you slept" and practice alerts keep their whole text.
  const extra = alert && !m.practice && !m.heldOvernight && m.items.length > 0 ? alertExtra(m, raw, !!m.tapped || !anyItemOpen(m)) : null;
  const next = extra && (opened ? asOpenedHistory(extra.next) : extra.next);
  const view = m.level === "summary" ? m.summary ?? null : null;
  const open = (r: Pick<SummaryRow, "board" | "ticketId">, key = itemStateKey(r)) => {
    rememberAlertControl(key);
    onOpenTicket(r.board, r.ticketId);
  };
  const boards = [...new Set(m.items.map((i) => i.boardName))];
  const off = !!busy || !!sign.busy;
  // An alert about one ticket (still there): Open ticket is its main button, Stop reminders goes in ⋯.
  const about = m.practice ? 0 : new Set(m.items.map((i) => `${i.board}/${i.ticketId}`)).size;
  const one = about === 1 ? m.items[0] : null;
  const oneTicket = one && m.itemState?.[itemStateKey(one)]?.state !== "removed" ? one : null;
  // About several: each has its Open, so the alert's own buttons are in a ⋯ by their heading.
  const several = alert && about > 1;
  const live = alert && !m.tapped && anyItemOpen(m);
  const menu = <CardMenu disabled={off} onStop={() => void stop("got-it")} onNotUrgent={() => void stop("not-urgent")} />;
  const why = m.why && !view && m.level !== "summary" && (
    <div className="msg-card msg-why">
      <div className="msg-label">{alert ? "Why I'm interrupting" : "Why"}</div>
      <div><TicketText text={m.why} /></div>
    </div>
  );
  return (
    <main className="messages-page message-page" ref={pageRef} {...swipe}>
      <div className="messages-top">
        <button className="link-btn msg-back" onClick={back}>{backLabel(history.state, isAlert)}</button>
        <span />
        <span />
      </div>
      <div className="messages-body">
        <div className="msg-row-head">
          <span className={`msg-badge b-${levelTone(m.level, m.held, m.practice)}`}>{levelLabel(m.level, m.held, m.practice)}</span>
          {m.by && <span className="msg-by"><AlertsMateFace name={m.by.name} size={20} />{alertsMateWords(m.by).who}</span>}
          <span className="muted small">{dayLabel(m.at, now)} {clock(m.at)}{boards.length ? ` · ${boards.join(", ")}` : ""}</span>
        </div>
        {m.heldOvernight && (
          <div className="msg-card msg-why">
            <div className="msg-label">While you slept</div>
            <div><TicketText text={m.heldOvernight} /></div>
          </div>
        )}
        <h1 className="msg-big">{m.oneLine}</h1>
        {opened && <div className="msg-opened" role="status"><CheckIcon size={16} />{opened}</div>}
        {ended && <div className="msg-opened" role="status"><CheckIcon size={16} />{ended}</div>}
        {next && <p className="msg-next">{next}</p>}
        {view ? <SummaryBody view={view} states={m.itemState} onOpen={open} /> : (extra ? extra.rest : body) && <div className="msg-text"><TicketText text={extra ? extra.rest : body} /></div>}
        {!(several && extra) && why}
        {!view && m.items.length > 0 && (
          <div className="msg-card">
            <div className="msg-tickets-head">
              <div className="msg-label">{m.items.length === 1 ? "Ticket" : `Tickets · ${m.items.length}`}</div>
              {several && live && menu}
            </div>
            {m.items.map((i) => {
              const st = m.itemState?.[itemStateKey(i)];
              const state = itemStateLabel(st);
              const line = state ? null : status?.lines[`${i.board}/${i.ticketId}`];
              return (
                <div key={`${i.board}/${i.ticketId}/${i.key ?? ""}`} className="msg-ticket">
                  <div className="grow">
                    <div className="msg-ttl">{i.title}</div>
                    {i.question && <div className="small msg-question"><TicketText text={i.question} /></div>}
                    <div className="muted small">{i.boardName}{line ? ` · ${line}` : ""}</div>
                    {state && <div className={`small msg-item-state s-${st!.state}`}>{state}</div>}
                  </div>
                  {st?.state !== "removed" && <button className="btn primary small" data-alert-control={itemStateKey(i)} onClick={() => open(i)} aria-label={`Open ${i.title}`}>Open</button>}
                </div>
              );
            })}
          </div>
        )}
        {several && extra && why}
        {(m.sends.length > 0 || m.readAt || m.tapped) && (
          <div className="msg-card">
            <div className="msg-label">What I did</div>
            <ol className="msg-trail">
              {m.sends.map((s, n) => (
                <li key={n} className={alert ? "u" : ""}>
                  <b>{clock(s.at)}</b> {channelLine(s)}
                </li>
              ))}
              {userTrail(m).map((u) => <li key={u.text} className="o"><b>{clock(u.at)}</b> {u.text}</li>)}
            </ol>
          </div>
        )}
        {m.level === "hello" && <PracticeAlert />}
        {status && asksNight(m, status.nightOptIn) && <NightQuestion night={status.night} />}
        <TellHelper multiline initial={draft.current.id === id ? draft.current.text : ""} onDraft={(text) => { draft.current = { id, text }; }} />
        {fix && !alert && (
          <div className="msg-actions">
            <button className="btn primary big" onClick={fix.run}>{fix.label}</button>
          </div>
        )}
        {alert && m.tapped && (
          <div className="msg-actions">
            <p className="msg-done small" role="status">{done ?? (m.practice ? "That stopped the reminder. Real alerts work the same way." : `You tapped ${tapWord(m.tapped.how)}: no more reminders for this.`)}</p>
          </div>
        )}
        {live && (!several || done) && (
          <div className="msg-actions">
            {done && <p className="msg-done small" role="status">{done}</p>}
            {several ? null : signItem ? (
              <>
                {(sign.gone ?? sign.failed) && <p className="alert-gone" role="alert">{sign.gone ?? sign.failed}</p>}
                {sign.words && !sign.gone && <p className="alert-task" role="status"><b>{sign.words.title}.</b> {sign.words.text}</p>}
                {!sign.gone && <button className={`btn big${sign.primary ? " primary" : ""}`} disabled={off || sign.off} onClick={() => void sign.act()}>{sign.label}</button>}
                <div className="msg-actions-row">
                  <button className={`btn big${sign.gone ? " primary" : ""}`} data-alert-control="primary" onClick={() => open(signItem, "primary")}>Open task</button>
                  {menu}
                </div>
              </>
            ) : oneTicket ? (
              <div className="msg-actions-row">
                <button className="btn primary big" data-alert-control="primary" onClick={() => open(oneTicket, "primary")}>Open ticket</button>
                {menu}
              </div>
            ) : fix ? (
              <div className="msg-actions-row">
                <button className="btn primary big" disabled={off} onClick={fix.run}>{fix.label}</button>
                {menu}
              </div>
            ) : (
              <>
                <button className="btn primary big" disabled={off} onClick={() => void stop("got-it")}>{busy === "got-it" ? "Stopping…" : "Stop reminders"}</button>
                <button className="btn big" disabled={off} onClick={() => void stop("not-urgent")}>{busy === "not-urgent" ? "Stopping…" : "Not urgent"}</button>
              </>
            )}
          </div>
        )}
      </div>
    </main>
  );
}

/** The night question with Yes / Not at night (shown while the user hasn't chosen). Saves the setting at once. */
export function NightQuestion({ night }: { night: { start: string; end: string } }) {
  const [busy, setBusy] = useState(false);
  const answer = async (allow: boolean) => {
    if (busy) return;
    setBusy(true);
    try {
      setHelperStatus(await helperApi.settings({ nightOptIn: allow }));
      toast(allow ? `Done: urgent alerts may wake you at night (${night.start}-${night.end}).` : "Done: nothing wakes you at night; urgent things wait for the morning.", { tone: "ok" });
    } catch (e) {
      toast((e as Error).message, { tone: "error" });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="msg-card night-ask">
      <div className="msg-label">At night</div>
      <div>{nightQuestion(night)}</div>
      <div className="muted small">Until you choose, nothing wakes you at night. You can change it any time in Settings.</div>
      <div className="night-ask-btns">
        <button className="btn primary" disabled={busy} onClick={() => void answer(true)}>Yes</button>
        <button className="btn" disabled={busy} onClick={() => void answer(false)}>Not at night</button>
      </div>
    </div>
  );
}

/** "Try a pretend urgent alert": one alert now, one reminder a minute later, stopped by Stop reminders (Settings, the hello page). */
export function PracticeAlert({ compact }: { compact?: boolean }) {
  const [busy, setBusy] = useState(false);
  const run = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const r = await helperApi.practice();
      toast("Pretend alert sent. Leave it unanswered for a minute to get its reminder, then tap Stop reminders.", { tone: "ok" });
      location.hash = messageHash(r.messageId);
    } catch (e) {
      toast((e as Error).message, { tone: "error" });
    } finally {
      setBusy(false);
    }
  };
  const button = <button type="button" className="btn small" disabled={busy} onClick={() => void run()}>{busy ? "Sending…" : "Try a pretend urgent alert"}</button>;
  if (compact) return button;
  return (
    <div className="msg-card">
      <div className="msg-ttl">See what an urgent alert looks like</div>
      <div className="muted small">Sends a pretend alert now and one reminder a minute later, like a real one. Tap Stop reminders to stop it. Nothing real changes.</div>
      <div>{button}</div>
    </div>
  );
}

/** A summary's page: new rows (under board headings when there are several boards), what still waits behind "Show all". */
function SummaryBody({ view, states, onOpen }: { view: SummaryView; states?: Record<string, ItemState>; onOpen: (r: SummaryRow) => void }) {
  const [all, setAll] = useState(() => history.state?.ckAlertExpanded === true);
  const rows = (list: SummaryRow[]) => (view.grouped ? rowsByBoard(list) : [{ board: "", boardName: "", rows: list }]).map((g) => (
    <div key={g.board || "all"} className="msg-group">
      {g.boardName && <div className="msg-label">{g.boardName}</div>}
      {g.rows.map((r) => {
        const st = states?.[itemStateKey(r)];
        const state = itemStateLabel(st);
        return (
          <div key={`${r.board}/${r.ticketId}/${r.key ?? ""}`} className="msg-ticket">
            <div className="grow">
              <div className="msg-ttl">{r.title}</div>
              <div className="msg-sum-label">{r.label}</div>
              {state && <div className={`small msg-item-state s-${st!.state}`}>{state}</div>}
            </div>
            {st?.state !== "removed" && <button className="btn primary small" data-alert-control={itemStateKey(r)} onClick={() => onOpen(r)} aria-label={`Open ${r.title}`}>Open</button>}
          </div>
        );
      })}
    </div>
  ));
  return (
    <>
      {view.new.length > 0 && <div className="msg-card msg-sum">{rows(view.new)}</div>}
      {(view.stillCount > 0 || (view.olderCount ?? 0) > 0) && (
        <div className="msg-card msg-sum">
          {view.stillCount > 0 && <div className="msg-sum-still">{stillWaitingLine(view)}</div>}
          {(view.olderCount ?? 0) > 0 && <div className="msg-sum-still">+{view.olderCount} older in Inbox</div>}
          {view.still.length > 0 && (
            <button className="link-btn msg-sum-toggle" aria-expanded={all} onClick={() => setAll(!all)}>
              {all ? "Hide the list" : `Show all ${view.stillCount} still waiting`}
            </button>
          )}
          {all && rows(view.still)}
        </div>
      )}
      {(view.checkins.length > 0 || view.olderCheckins > 0) && (
        <div className="msg-card msg-sum">
          <div className="msg-label">From your check-ins</div>
          {rows(view.checkins)}
          {view.olderCheckins > 0 && <div className="muted small">+{view.olderCheckins} older from check-ins</div>}
        </div>
      )}
      {view.notes.map((n) => <p key={n} className="msg-text msg-note">{n}</p>)}
    </>
  );
}

function channelLine(s: Message["sends"][number]): string {
  const name = s.channel === "push" ? "Phone push" : s.channel === "mac" ? `This ${machine()}` : s.channel === "webhook" ? "ntfy" : s.channel;
  if (!s.ok) return `${name}: didn't arrive${s.error ? ` (${s.error})` : ""}`;
  if (s.channel === "push" && s.devices !== undefined) return `${name} to ${s.devices === 1 ? "1 phone" : `${s.devices} phones`}`;
  return name;
}

/**
 * What the one-time notice says: who tells the user what, their night, the awake rule. The top bar's and the Inbox's.
 * With nobody watching the alerts it keeps its older words.
 */
export function NoticeWords({ status }: { status: HelperStatus }) {
  const { Who } = alertsMateWords(status.by);
  const night = `Your night is ${status.night.start} to ${status.night.end}.`;
  if (!status.on) {
    return (
      <span>
        <b>Notifications now come grouped.</b> {Who} sends routine waits together in a summary and interrupts you only when
        something is urgent, reminding you until you act. {night}
        {" "}Alerts need this {machine()} on and awake; a closed lid means no alerts.
      </span>
    );
  }
  return (
    <span>
      <b>{Who} tells you when something needs you.</b> Urgent things come at once, the rest in a summary. {night} This {machine()} must be on and awake.
    </span>
  );
}

/**
 * The one-time notice about alerts, once the board has something to tell about (`noticeDue` in helper/helper.ts).
 * Got it (or Settings) tells the board it was seen, on every screen.
 */
export function HelperNotice({ status, onSettings, onSeen, inline }: { status: HelperStatus; onSettings: () => void; onSeen: () => void; inline?: boolean }) {
  return (
    <div className={`banner info helper-notice${inline ? " inline" : ""}`} role="status">
      <NoticeWords status={status} />
      <button className="btn small" onClick={() => { onSeen(); onSettings(); }}>Settings</button>
      <button className="btn small primary" onClick={onSeen}>Got it</button>
    </div>
  );
}
