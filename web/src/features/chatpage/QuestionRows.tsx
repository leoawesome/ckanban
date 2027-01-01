// A teammate's question in the list beside the chat: a row like a ticket's, answered in place. The answer goes to the
// teammate's chat as the user's message; which question it answers goes along (contracts/api.md, "Saved questions").
import { useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { RowMore, TOUCH_QUERY } from "../helper/Inbox";
import { SwipeRow } from "../helper/SwipeRow";
import { toast } from "../../components/toast";
import { useNow } from "../../hooks/useNow";
import { useMedia } from "../../hooks/usePhone";
import { usePersistentState } from "../../hooks/usePersistentState";
import type { PageQuestion } from "../../lib/api";
import { uploadTokens } from "../../lib/attachText";
import { autoGrow } from "../../lib/autoGrow";
import { copyText } from "../../lib/share";
import { browserStore, draftKey, forget } from "../../lib/drafts";
import { enterSends, isTouch } from "../../lib/enterSends";
import { refused } from "../../lib/refused";
import { allSnoozes, snoozeEndText, UNLESS_URGENT, type SnoozeLength } from "../../lib/snooze";
import { QuickReplies } from "../chat/QuickReplies";
import { SEND_LIMIT_MS } from "../chat/SendRecovery";
import { Markdown } from "../chat/Transcript";
import { draftText, editDraft, isTypedDraft, whose, type ChatDraft } from "../chat/useChatSend";
import { listedNow, setListed, useListed } from "./answers";
import { MatesContext } from "./ticketWords";
import { questionKey, useQuestionList } from "./useQuestions";

const useAsker = (q: PageQuestion) => useContext(MatesContext).find((m) => m.bot === q.bot)?.label ?? "a teammate";

/** What a swipe does, as on a ticket's row. */
const SWIPES = { done: false, snooze: true };

export interface QuestionRowProps {
  q: PageQuestion;
  leaving: boolean;
  onShow: (q: PageQuestion) => void;
  onSnooze: (q: PageQuestion, len: SnoozeLength) => boolean;
  onDismiss: (q: PageQuestion) => void;
  /** It was sent: the keyboard goes on with the next row. */
  onAnswered: () => void;
}

export function QuestionRow({ q, leaving, onShow, onSnooze, onDismiss, onAnswered }: QuestionRowProps) {
  const key = questionKey(q), who = useAsker(q);
  const open = useListed() === key;
  const touch = useMedia(TOUCH_QUERY);
  return (
    <li className={`chatp-row${open ? " open" : ""}${leaving ? " leaving" : ""}`}>
      <SwipeRow on={touch} allowed={SWIPES} onAction={() => onSnooze(q, "day")}>
        <div className="chatp-row-in has-act">
          <button type="button" className="chatp-go" data-ticket={key} onClick={() => onShow(q)}>
            <span className="chatp-words">
              <span className="chatp-title">{q.title}</span>
              <span className="chatp-ask">{q.form ? `${q.form.count} question${q.form.count === 1 ? "" : "s"}` : q.question}</span>
              <span className="chatp-meta">{q.form ? `${who}'s chat` : `Question in ${who}'s chat`}</span>
            </span>
          </button>
          <div className="chatp-acts">
            <RowMore snooze label={q.title} actions={() => allSnoozes().map((s) => ({ label: s.label, title: s.title.replace(UNLESS_URGENT, ""), run: () => { onSnooze(q, s.len); } }))} />
            {/* A form stands in the chat, and only there: it opens at it. */}
            {q.form ? <button type="button" className="btn chatp-act" aria-label={`Answer: ${q.title}`} onClick={() => onShow(q)}>Answer</button>
            : <button type="button" className="btn chatp-act" aria-expanded={open} aria-label={`${open ? "Close" : "Answer"}: ${q.title}`} onClick={() => setListed(open ? null : key)}>{open ? "Close" : "Answer"}</button>}
          </div>
        </div>
      </SwipeRow>
      {open && !q.form && <div className="chatp-row-answer"><QuestionAnswer {...{ q, who, onShow, onDismiss, onAnswered }} /></div>}
    </li>
  );
}

/** One the user put off: whose it is, when it comes back, and Unsnooze. */
export function SnoozedQuestion({ q, leaving, onShow, onBack }: { q: PageQuestion; leaving: boolean; onShow: (q: PageQuestion) => void; onBack: (q: PageQuestion) => void }) {
  const now = useNow(), who = useAsker(q);
  return (
    <li className={`chatp-row snoozed${leaving ? " leaving" : ""}`}>
      <div className="chatp-row-in has-act">
        <button type="button" className="chatp-go" data-ticket={questionKey(q)} onClick={() => onShow(q)}>
          <span className="chatp-words">
            <span className="chatp-title">{q.title}</span>
            <span className="chatp-meta">Question in {who}'s chat{q.snoozedUntil && ` · ${snoozeEndText(q.snoozedUntil, now)}`}</span>
          </span>
        </button>
        <div className="chatp-acts"><button type="button" className="btn ghost chatp-act" aria-label={`Unsnooze: ${q.title}`} onClick={() => onBack(q)}>Unsnooze</button></div>
      </div>
    </li>
  );
}

function QuestionAnswer({ q, who, onShow, onDismiss, onAnswered }: { q: PageQuestion; who: string } & Pick<QuestionRowProps, "onShow" | "onDismiss" | "onAnswered">) {
  const { answer } = useQuestionList();
  const kept = draftKey("chat-page", q.id);
  /** The question as the user has it in front of them. When it changes under them, they look at it again first: a yes is never for a draft they haven't seen. */
  const [saw, setSaw] = useState(q);
  const changed = q.rev !== saw.rev;
  const [draft, setDraft] = usePersistentState<ChatDraft>(kept, () => "", (v) => !draftText(v).trim(),
    (v) => typeof v === "string" || isTypedDraft(v) || typeof (v as { suggestion?: unknown })?.suggestion === "string");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const busy = useRef(false);
  /** The last try: the same words again are the same message, which the board takes once. */
  const last = useRef<{ text: string; requestId: string } | null>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const text = draftText(draft), words = text.trim();
  useLayoutEffect(() => autoGrow(box.current, 6), [text]);
  // A phone's keyboard comes only with a tap on the box.
  useEffect(() => { if (!isTouch()) box.current?.focus({ preventScroll: true }); }, []);
  /** Turned down, and the row is still open: when it goes too (closed meanwhile), the words and the reason stay in a message. */
  const failed = useRef<{ why: string; said: string } | null>(null);
  useEffect(() => () => {
    const f = failed.current;
    if (f && listedNow() === questionKey(q)) toast(f.why, { tone: "error", always: true, action: { label: "Copy your answer", run: () => void copyText(f.said, "Copied") } });
  }, []);
  const send = async (said: string, typed: boolean) => {
    if (busy.current || changed) return;
    busy.current = true;
    setSending(true);
    setError(null);
    failed.current = null;
    if (last.current?.text !== said) last.current = { text: said, requestId: crypto.randomUUID() };
    try {
      await answer(saw, { text: said, typed, requestId: last.current.requestId }, AbortSignal.timeout(SEND_LIMIT_MS));
      forget(browserStore(), kept);
      onAnswered();
    } catch (e) {
      const no = refused(e as { status?: number; body?: unknown });
      if (no) last.current = null;
      const why = no ? (e as Error).message : "This may not have been sent. You can send it again: it won't go in twice.";
      failed.current = { why, said };
      setError(why);
    } finally {
      busy.current = false;
      setSending(false);
    }
  };
  const off = !words || uploadTokens(words).length > 0 || sending || changed;
  const go = () => { if (!off) void send(words, whose(draft, words).typed); };
  return (
    <div className="tk-answer chatp-question" role="group" aria-label={`Answer: ${q.title}`}>
      {q.background && <div className="chatp-about"><Markdown text={q.background} drafts /></div>}
      {changed && <div className="chatp-question-changed" role="status">
        <span>{who} changed this question. Read it again before you answer.</span>
        <button type="button" className="btn" onClick={() => { setSaw(q); setError(null); if (!isTouch()) box.current?.focus({ preventScroll: true }); }}>I’ve read it</button>
      </div>}
      {q.choices.length > 0 && <QuickReplies replies={q.choices} disabled={sending || changed} onTap={(t) => void send(t, false)}
        onEdit={(t) => { setDraft({ suggestion: t }); requestAnimationFrame(() => { box.current?.focus(); box.current?.setSelectionRange(t.length, t.length); }); }} />}
      <form className="tk-reply" onSubmit={(e) => { e.preventDefault(); go(); }}>
        <textarea ref={box} rows={1} value={text} readOnly={sending} placeholder="Write your answer" aria-label={`Your answer: ${q.title}`}
          onChange={(e) => setDraft((d) => editDraft(d, e.target.value))}
          onKeyDown={(e) => { if (enterSends(e)) { e.preventDefault(); go(); } }} />
        <button type="submit" className="btn primary" disabled={off}>{sending ? "Sending…" : "Send"}</button>
      </form>
      {error && !changed && <p className="tk-answer-error" role="alert">{error}</p>}
      <div className="chatp-question-foot">
        <button type="button" className="link-btn" onClick={() => onShow(q)}>Show in {who}'s chat</button>
        <button type="button" className="link-btn" disabled={sending} onClick={() => onDismiss(q)}>Dismiss</button>
      </div>
    </div>
  );
}
