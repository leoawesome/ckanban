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
import { allSnoozes, snoozeEndText, snoozeWords, type SnoozeLength } from "../../lib/snooze";
import type { PageQuestion, PageTicket } from "../../lib/api";
import { AnswerHere } from "./AnswerHere";
import { listedNow, setListed, useListed, useRowAnswer } from "./answers";
import { canSnooze, snooze, unsnooze } from "./snooze";
import { otherLine, viewed, type HomeView } from "./homeView";
import { askWords, checkWords, GROUPS, inGroup, MatesContext, pausedItself, rowWho, STATE_WORDS, type GroupId } from "./ticketWords";
import { QuestionRow, SnoozedQuestion } from "./QuestionRows";
import { asking, questionKey, useQuestionList, viewedQuestions } from "./useQuestions";
import { keyOf, type AllTickets } from "./useAllTickets";
import { toast } from "../../components/toast";

/** The server sends at most this many done ones (DONE_MAX in tickets.rs). */
const DONE_MAX = 60;

/** `answer`: into the ticket's form or message box. */
export type OpenRow = (t: PageTicket, answer: boolean) => void;

/** The board's name in a row; `away`: in stronger text, in the list of a teammate at home on another board. */
const BoardName = ({ t, away }: { t: PageTicket; away: boolean }) => (away ? <b className="chatp-away">{t.boardName}</b> : <>{t.boardName}</>);

function Row({ t, away, leaving, onOpen, onDone, onSnooze }: { t: PageTicket; away: boolean; leaving: boolean; onOpen: OpenRow; onDone: (t: PageTicket) => void; onSnooze: (t: PageTicket, len: SnoozeLength) => boolean }) {
  const who = rowWho(t, useContext(MatesContext));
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
            <span className="chatp-meta">{state === "stuck" && <><b className="chatp-stuck">{STATE_WORDS.stuck}</b> · </>}<span><BoardName t={t} away={away} />{who && ` · ${who}`}</span></span>
          </span>
        </button>
        {(act || waits) && <div className="chatp-acts">
        {waits && <RowMore snooze label={t.title ?? ""} actions={() => allSnoozes().map((s) => ({ label: s.label, title: s.title, run: () => { onSnooze(t, s.len); } }))} />}
        {/* A message that waits for Send, a key or a connection has no question to answer here: the ticket opens. */}
        {answers && <button type="button" className="btn chatp-act" aria-expanded={question ? asking : undefined} aria-label={`${asking ? "Close" : "Answer"}: ${t.title}`}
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
function SnoozedRow({ t, away, leaving, onOpen, onBack }: { t: PageTicket; away: boolean; leaving: boolean; onOpen: OpenRow; onBack: (t: PageTicket) => void }) {
  const now = useNow();
  return (
    <li className={`chatp-row snoozed${leaving ? " leaving" : ""}`}>
      <div className="chatp-row-in has-act">
        <button type="button" className="chatp-go" data-ticket={keyOf(t)} onClick={() => onOpen(t, false)}>
          <span className="chatp-words">
            <span className="chatp-title">{t.title}</span>
            <span className="chatp-meta"><BoardName t={t} away={away} />{t.snoozedUntil && ` · ${snoozeEndText(t.snoozedUntil, now)}`}</span>
          </span>
        </button>
        <div className="chatp-acts"><button type="button" className="btn ghost chatp-act" aria-label={`Unsnooze: ${t.title}`} onClick={() => onBack(t)}>Unsnooze</button></div>
      </div>
    </li>
  );
}

/** One that comes back by itself at its next check: its board and when. The ticket has Follow up now and Stop. */
function WaitingRow({ t, away, onOpen }: { t: PageTicket; away: boolean; onOpen: OpenRow }) {
  const now = useNow();
  return (
    <li className="chatp-row">
      <div className="chatp-row-in">
        <button type="button" className="chatp-go" data-ticket={keyOf(t)} onClick={() => onOpen(t, false)}>
          <span className="chatp-words">
            <span className="chatp-title">{t.title}</span>
            <span className="chatp-meta"><BoardName t={t} away={away} /> · {checkWords(t.followUp!, now)}</span>
          </span>
        </button>
      </div>
    </li>
  );
}

/** What a swipe does: left puts it off for a day, as in the Inbox. */
const SWIPES = { done: false, snooze: true };
/** A question of a teammate's chat stands in the list like a ticket, before the tickets. */
type Item = PageTicket | PageQuestion;
const isQuestion = (x: Item): x is PageQuestion => "question" in x;
const FOLDED: ReadonlySet<GroupId> = new Set(["waiting", "snoozed", "done"]);

/**
 * Every board's tickets in the board's tiles, one for each group: the right side on a computer, the sheet on a phone. Waiting
 * (soonest check first), Snoozed (soonest back first) and Done today are folded until a click. A row that waits has a clock beside its button (snooze.tsx). What rests at a usage limit and goes on by itself stands at the end of Working. A tile shows 30 rows, then 30 more for each "Show more". ↑↓, Home and End go through the rows, Enter opens one, d marks one done and s snoozes it for a day (or ends its snooze) as in the Inbox. Answer opens its question in the row.
 * A teammate's saved question (QuestionRows.tsx) stands first in Needs you: its row and Enter show it in its chat (`onShow`: on a phone the sheet closes first).
 * `view`: a teammate with a home board is open. Then its own list shows first, and the line above the tiles goes to every board's and back.
 */
export function TicketList({ all, view, onOpen, onShow }: { all: AllTickets; view?: HomeView | null; onOpen: OpenRow; onShow?: (q: PageQuestion) => void }) {
  const questions = useQuestionList();
  const { page, more } = usePaged();
  const { clear, busy, leaving } = useSafeClear();
  const [unfolded, setUnfolded] = useState<ReadonlySet<GroupId>>(new Set());
  const box = useRef<HTMLDivElement>(null);
  const stops = () => [...(box.current?.querySelectorAll<HTMLButtonElement>(".chatp-other-boards, .chatp-go, .show-more-row, .chatp-fold") ?? [])];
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
  const leave = (key: string, act: () => void) => {
    const i = at();
    return clear(key, () => {
      if (i >= 0) (stops()[i + 1] ?? stops()[i - 1])?.focus();
      act();
    });
  };
  const putOff = (t: PageTicket, len: SnoozeLength) => leave(keyOf(t), () => {
    if (listedNow() === keyOf(t)) setListed(null);
    void snooze(all, t, len);
  });
  const bringBack = (t: PageTicket) => leave(keyOf(t), () => void unsnooze(all, t));
  const closeListed = (q: PageQuestion) => { if (listedNow() === questionKey(q)) setListed(null); };
  const putOffQuestion = (q: PageQuestion, len: SnoozeLength) => leave(questionKey(q), () => {
    closeListed(q);
    const now = Date.now();
    void questions.snooze(q, len, now).then((ok) => { if (ok) toast(<>Snoozed {snoozeWords(len, now)}: <b>{q.title}</b></>, { action: { label: "Undo", run: () => void questions.unsnooze(q) } }); });
  });
  const dismiss = (q: PageQuestion) => leave(questionKey(q), () => {
    closeListed(q);
    void questions.dismiss(q).then((ok) => { if (ok) toast(<>Dismissed: <b>{q.title}</b></>, { action: { label: "Undo", run: () => void questions.reopen(q) } }); });
  });
  const bringBackQuestion = (q: PageQuestion) => leave(questionKey(q), () => void questions.unsnooze(q));
  const show = (q: PageQuestion) => { if (!busy()) (onShow ?? questions.show)(q); };
  /** The list has the answer: its row is gone, and the keyboard is on the one that took its place. */
  const answered = (q: PageQuestion) => {
    const i = stops().findIndex((s) => s.dataset.ticket === questionKey(q));
    closeListed(q);
    if (i >= 0) requestAnimationFrame(() => { if (document.activeElement === document.body) (stops()[i] ?? stops()[i - 1])?.focus({ preventScroll: true }); });
  };
  const open: OpenRow = (t, answer) => { if (!busy()) onOpen(t, answer); };
  // Closed with the list: the chat shows the question again.
  useEffect(() => () => setListed(null), []);
  const tickets = all.tickets && viewed(all.tickets, view);
  const mine = viewedQuestions(questions.list, view), waiting = asking(mine);
  // An open question whose row isn't in this list: the chat shows it again.
  const listed = useListed();
  const lost = !!listed && !!tickets && !tickets.some((t) => keyOf(t) === listed) && !waiting.some((q) => questionKey(q) === listed);
  useEffect(() => { if (lost) setListed(null); }, [lost]);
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
      const q = mine.find((x) => questionKey(x) === stops()[i].dataset.ticket);
      if (q) {
        e.preventDefault();
        if (!e.repeat) (q.snoozedUntil ? bringBackQuestion(q) : putOffQuestion(q, "day"));
        return;
      }
      const t = all.tickets?.find((x) => keyOf(x) === stops()[i].dataset.ticket);
      if (!t || !(t.state === "snoozed" || canSnooze(t.state))) return;
      e.preventDefault();
      if (!e.repeat) (t.state === "snoozed" ? bringBack(t) : putOff(t, "day"));
    }
  };

  if (!all.tickets || !tickets) return <LoadState error={all.error} rows={6} onRetry={all.reload} />;
  const groups = new Map<GroupId, Item[]>();
  if (waiting.length) groups.set("needs", waiting);
  const later = mine.filter((q) => q.snoozedUntil);
  if (later.length) groups.set("snoozed", later);
  const paused = tickets.filter(pausedItself);
  for (const t of tickets) {
    const g = inGroup(t);
    if (g) groups.set(g, [...(groups.get(g) ?? []), t]);
  }
  (groups.get("waiting") as PageTicket[] | undefined)?.sort((a, b) => a.followUp!.dueAt.localeCompare(b.followUp!.dueAt));
  groups.get("snoozed")?.sort((a, b) => (a.snoozedUntil ?? "").localeCompare(b.snoozedUntil ?? ""));
  const working = groups.get("working")?.length ?? 0;
  if (paused.length) groups.set("working", [...(groups.get("working") ?? []), ...paused]);
  const line = view && otherLine(all.tickets, view, questions.list);
  const away = (t: PageTicket) => !!view && !view.all && t.board !== view.board.slug;
  return (
    <div className="chatp-list" ref={box} onKeyDown={onKey}>
      {all.error && <LoadNotice retrying={false} onRetry={all.reload}>Couldn’t refresh tickets. Showing the last results.</LoadNotice>}
      {questions.failed && <LoadNotice retrying={false} onRetry={questions.reload}>Couldn’t load the questions your teammates asked in their chats.</LoadNotice>}
      {/* The same button in both lists, so the keyboard stays on it. */}
      {line && <button type="button" className={`chatp-other-boards${line.needs ? " is-needs" : ""}`} onClick={() => view.setAll(!view.all)}>
        {line.needs > 0 && <i aria-hidden />}<span>{line.text}</span><ChevronRightIcon size={14} aria-hidden />
      </button>}
      {!groups.size && <p className="chatp-none">{!view || view.all ? "Nothing needs you, and nothing is running." : `Nothing on ${view.board.name} needs you, and nothing is running there.`} A ticket you hand out shows here.</p>}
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
            <ul>{shown.map((t) => (isQuestion(t) ? (id === "snoozed" ? <SnoozedQuestion key={questionKey(t)} q={t} leaving={leaving(questionKey(t))} onShow={show} onBack={bringBackQuestion} />
                : <QuestionRow key={questionKey(t)} q={t} leaving={leaving(questionKey(t))} onShow={show} onSnooze={putOffQuestion} onDismiss={dismiss} onAnswered={() => answered(t)} />)
              : id === "snoozed" ? <SnoozedRow key={keyOf(t)} t={t} away={away(t)} leaving={leaving(keyOf(t))} onOpen={open} onBack={bringBack} />
              : id === "waiting" ? <WaitingRow key={keyOf(t)} t={t} away={away(t)} onOpen={open} />
              : <Row key={keyOf(t)} t={t} away={away(t)} leaving={leaving(keyOf(t))} onOpen={open} onDone={(x) => void finish(x)} onSnooze={putOff} />))}</ul>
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
