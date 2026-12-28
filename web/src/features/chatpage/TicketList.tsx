import { useContext, useEffect, useRef, useState, type KeyboardEvent } from "react";
import { LoadNotice, RowMore, ShowMore, TOUCH_QUERY, usePaged } from "../helper/Inbox";
import { SwipeRow } from "../helper/SwipeRow";
import { focusStop, stepStop } from "../helper/inboxStops";
import { noteOwnAction } from "../helper/sounds";
import { maySetDone } from "../share/store";
import { doneOnBoard } from "../../app/useInboxActions";
import { LoadState } from "../../components/formParts";
import { ChevronRightIcon } from "../../components/icons";
import { useNow } from "../../hooks/useNow";
import { useMedia } from "../../hooks/usePhone";
import { useSafeClear } from "../../hooks/useSafeClear";
import { allSnoozes, snoozeEndText, type SnoozeLength } from "../../lib/snooze";
import type { PageTicket } from "../../lib/api";
import { AnswerHere } from "./AnswerHere";
import { listedNow, setListed, useListed, useRowAnswer } from "./answers";
import { canSnooze, snooze, unsnooze } from "./snooze";
import { askWords, checkWords, GROUPS, inGroup, MatesContext, pausedItself, rowWho, STATE_WORDS, type GroupId } from "./ticketWords";
import { keyOf, type AllTickets } from "./useAllTickets";

/** The server sends at most this many done ones (DONE_MAX in tickets.rs). */
const DONE_MAX = 60;

/** `answer`: into the ticket's form or message box. */
export type OpenRow = (t: PageTicket, answer: boolean) => void;

function Row({ t, leaving, onOpen, onDone, onSnooze }: { t: PageTicket; leaving: boolean; onOpen: OpenRow; onDone: (t: PageTicket) => void; onSnooze: (t: PageTicket, len: SnoozeLength) => boolean }) {
  const place = [t.boardName, rowWho(t, useContext(MatesContext))].filter(Boolean).join(" · ");
  const key = keyOf(t);
  const { open: question, there, said, state } = useRowAnswer(t);
  const asking = useListed() === key && !!question;
  /** Its one button stands in the row: there is nothing to open first. */
  const alone = question?.words === false ? question : null;
  const answers = !alone && (state === "asks" || there || (state === "stuck" && !!question));
  const ask = askWords(t);
  const act = answers || !!alone || state === "check";
  const waits = canSnooze(state);
  const touch = useMedia(TOUCH_QUERY);
  const inside = (
      <div className={`chatp-row-in${act || waits ? " has-act" : ""}`}>
        <button type="button" className="chatp-go" data-ticket={key} onClick={() => onOpen(t, false)}>
          <span className="chatp-words">
            <span className="chatp-title">{t.title}</span>
            {ask && !(said || (asking && question.form)) && <span className="chatp-ask">{ask}</span>}
            {said && <span className="chatp-ask">{said}</span>}
            {/* The tile says the state; only a stuck one differs from its tile's name. */}
            <span className="chatp-meta">{state === "stuck" && <><b className="chatp-stuck">{STATE_WORDS.stuck}</b> · </>}{place}</span>
          </span>
        </button>
        {(act || waits) && <div className="chatp-acts">
        {waits && <RowMore snooze label={t.title ?? ""} actions={() => allSnoozes().map((s) => ({ label: s.label, title: s.title, run: () => { onSnooze(t, s.len); } }))} />}
        {/* A message that waits for Send, a key or a connection has no question to answer here: the ticket opens. */}
        {answers && <button type="button" className={`btn chatp-act${asking ? "" : " primary"}`} aria-expanded={question ? asking : undefined} aria-label={`${asking ? "Close" : "Answer"}: ${t.title}`}
          onClick={() => (question ? setListed(asking ? null : key) : onOpen(t, true))}>{asking ? "Close" : "Answer"}</button>}
        {state === "check" && <button type="button" className="btn chatp-act" aria-label={`Mark done: ${t.title}`} onClick={() => onDone(t)}>Mark done</button>}
        {alone && <div className="chatp-alone"><AnswerHere t={t} answer={alone} /></div>}
        </div>}
      </div>
  );
  return (
    <li className={`chatp-row${leaving ? " leaving" : ""}`}>
      {waits ? <SwipeRow on={touch} allowed={SWIPES} onAction={() => onSnooze(t, "day")}>{inside}</SwipeRow> : inside}
      {asking && !alone && <div className="chatp-row-answer"><AnswerHere t={t} answer={question} asked onDone={() => setListed(null)} /></div>}
    </li>
  );
}

/** One the user put off: its board, when it comes back, and Unsnooze. */
function SnoozedRow({ t, leaving, onOpen, onBack }: { t: PageTicket; leaving: boolean; onOpen: OpenRow; onBack: (t: PageTicket) => void }) {
  const now = useNow();
  return (
    <li className={`chatp-row snoozed${leaving ? " leaving" : ""}`}>
      <div className="chatp-row-in has-act">
        <button type="button" className="chatp-go" data-ticket={keyOf(t)} onClick={() => onOpen(t, false)}>
          <span className="chatp-words">
            <span className="chatp-title">{t.title}</span>
            <span className="chatp-meta">{t.boardName}{t.snoozedUntil && ` · ${snoozeEndText(t.snoozedUntil, now)}`}</span>
          </span>
        </button>
        <div className="chatp-acts"><button type="button" className="btn ghost chatp-act" aria-label={`Unsnooze: ${t.title}`} onClick={() => onBack(t)}>Unsnooze</button></div>
      </div>
    </li>
  );
}

/** One that comes back by itself at its next check: its board and when. The ticket has Follow up now and Stop. */
function WaitingRow({ t, onOpen }: { t: PageTicket; onOpen: OpenRow }) {
  const now = useNow();
  return (
    <li className="chatp-row">
      <div className="chatp-row-in">
        <button type="button" className="chatp-go" data-ticket={keyOf(t)} onClick={() => onOpen(t, false)}>
          <span className="chatp-words">
            <span className="chatp-title">{t.title}</span>
            <span className="chatp-meta">{t.boardName} · {checkWords(t.followUp!, now)}</span>
          </span>
        </button>
      </div>
    </li>
  );
}

/** What a swipe does: left puts it off for a day, as in the Inbox. */
const SWIPES = { done: false, snooze: true };
const FOLDED: ReadonlySet<GroupId> = new Set(["waiting", "snoozed", "done"]);

/**
 * Every board's tickets in the board's tiles, one for each group: the right side on a computer, the sheet on a phone. Waiting
 * (soonest check first), Snoozed (soonest back first) and Done today are folded until a click. A row that waits has a clock beside its button (snooze.tsx). What rests at a usage limit and goes on by itself stands at the end of Working. A tile shows 30 rows, then 30 more for each "Show more". ↑↓, Home and End go through the rows, Enter opens one, d marks one done and s snoozes it for a day (or ends its snooze) as in the Inbox. Answer opens its question in the row.
 */
export function TicketList({ all, onOpen }: { all: AllTickets; onOpen: OpenRow }) {
  const { page, more } = usePaged();
  const { clear, busy, leaving } = useSafeClear();
  const [unfolded, setUnfolded] = useState<ReadonlySet<GroupId>>(new Set());
  const box = useRef<HTMLDivElement>(null);
  const stops = () => [...(box.current?.querySelectorAll<HTMLButtonElement>(".chatp-go, .show-more-row, .chatp-fold") ?? [])];
  const at = () => {
    const el = document.activeElement;
    const row = el?.closest(".chatp-row")?.querySelector(".chatp-go") ?? el;
    return stops().indexOf(row as HTMLButtonElement);
  };
  const finish = async (t: PageTicket) => {
    // Done ends sharing: asked before the row leaves.
    if (busy() || !(await maySetDone(t.board, t.id))) return;
    const i = at();
    clear(keyOf(t), () => {
      noteOwnAction(keyOf(t));
      // The keyboard goes on with the next row, before this one moves to Done today.
      if (i >= 0) (stops()[i + 1] ?? stops()[i - 1])?.focus();
      void all.finish(t, () => doneOnBoard({ id: t.id, profile: t.board, title: t.title ?? "" },
        // As an Inbox row: a run that started since keeps the ticket open.
        (now) => (now?.running && now.attention?.kind === "review" ? {} : { sawStatus: "review" }), all.reload));
    });
  };
  const leave = (t: PageTicket, act: () => void) => {
    const i = at();
    return clear(keyOf(t), () => {
      if (i >= 0) (stops()[i + 1] ?? stops()[i - 1])?.focus();
      act();
    });
  };
  const putOff = (t: PageTicket, len: SnoozeLength) => leave(t, () => {
    if (listedNow() === keyOf(t)) setListed(null);
    void snooze(all, t, len);
  });
  const bringBack = (t: PageTicket) => leave(t, () => void unsnooze(all, t));
  const open: OpenRow = (t, answer) => { if (!busy()) onOpen(t, answer); };
  // Closed with the list: the chat shows the question again.
  useEffect(() => () => setListed(null), []);
  const onKey = (e: KeyboardEvent) => {
    // The keys of an open question are its own.
    if (e.metaKey || e.ctrlKey || e.altKey || (e.target as Element).closest(".tk-answer, .row-more-menu")) return;
    const i = at();
    const to = stepStop(e.key, i);
    if (to !== null) {
      e.preventDefault();
      focusStop(stops(), to);
    } else if (e.key.toLowerCase() === "d" && i >= 0) {
      const t = all.tickets?.find((x) => keyOf(x) === stops()[i].dataset.ticket);
      if (t?.state !== "check") return;
      e.preventDefault();
      if (!e.repeat) void finish(t);
    } else if (e.key.toLowerCase() === "s" && i >= 0) {
      const t = all.tickets?.find((x) => keyOf(x) === stops()[i].dataset.ticket);
      if (!t || !(t.state === "snoozed" || canSnooze(t.state))) return;
      e.preventDefault();
      if (!e.repeat) (t.state === "snoozed" ? bringBack(t) : putOff(t, "day"));
    }
  };

  if (!all.tickets) return <LoadState error={all.error} rows={6} onRetry={all.reload} />;
  const groups = new Map<GroupId, PageTicket[]>();
  const paused = all.tickets.filter(pausedItself);
  for (const t of all.tickets) {
    const g = inGroup(t);
    if (g) groups.set(g, [...(groups.get(g) ?? []), t]);
  }
  groups.get("waiting")?.sort((a, b) => a.followUp!.dueAt.localeCompare(b.followUp!.dueAt));
  groups.get("snoozed")?.sort((a, b) => (a.snoozedUntil ?? "").localeCompare(b.snoozedUntil ?? ""));
  const working = groups.get("working")?.length ?? 0;
  if (paused.length) groups.set("working", [...(groups.get("working") ?? []), ...paused]);
  return (
    <div className="chatp-list" ref={box} onKeyDown={onKey}>
      {all.error && <LoadNotice retrying={false} onRetry={all.reload}>Couldn’t refresh tickets. Showing the last results.</LoadNotice>}
      {!groups.size && <p className="chatp-none">Nothing needs you, and nothing is running. A ticket you hand out shows here.</p>}
      {GROUPS.map(({ id, title }) => {
        const list = groups.get(id);
        if (!list) return null;
        const shown = page(id, list);
        const folds = FOLDED.has(id), shut = folds && !unfolded.has(id);
        // The paused ones at its end aren't at work: they don't count.
        const n = id === "working" ? working : list.length;
        const name = <><i aria-hidden />{title}{n > 0 && <> <b>{id === "done" && n >= DONE_MAX ? `${DONE_MAX}+` : n}</b></>}</>;
        const head = <h3 className={`chatp-group is-${id}`} id={`chatp-g-${id}`}>
          {folds ? <button type="button" className="chatp-fold" aria-expanded={!shut} onClick={() => setUnfolded((o) => new Set(shut ? [...o, id] : [...o].filter((x) => x !== id)))}>{name}<ChevronRightIcon size={14} aria-hidden /></button> : name}
        </h3>;
        if (shut) return <section key={id} className={`chatp-tile is-${id} shut`} aria-labelledby={`chatp-g-${id}`}>{head}</section>;
        return (
          <section key={id} className={`chatp-tile is-${id}`} aria-labelledby={`chatp-g-${id}`}>
            {head}
            <ul>{shown.map((t) => (id === "snoozed" ? <SnoozedRow key={keyOf(t)} t={t} leaving={leaving(keyOf(t))} onOpen={open} onBack={bringBack} />
              : id === "waiting" ? <WaitingRow key={keyOf(t)} t={t} onOpen={open} />
              : <Row key={keyOf(t)} t={t} leaving={leaving(keyOf(t))} onOpen={open} onDone={(x) => void finish(x)} onSnooze={putOff} />))}</ul>
            <ShowMore total={list.length} shown={shown.length} onClick={(e) => {
              const i = stops().indexOf(e.currentTarget);
              more(id);
              requestAnimationFrame(() => focusStop(stops(), i));
            }} />
          </section>
        );
      })}
    </div>
  );
}
