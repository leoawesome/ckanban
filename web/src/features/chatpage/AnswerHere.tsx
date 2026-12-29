// A ticket's question where the ticket is named: the ticket's own form, or its quick buttons and a box for words. The answer goes to the ticket's
// chat the way the form there sends it; no teammate passes it on.
import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { usePersistentState } from "../../hooks/usePersistentState";
import { api, NotStarted, type PageTicket, type QuickButton, type TicketAnswer } from "../../lib/api";
import { uploadTokens, splitPhotos } from "../../lib/attachText";
import { autoGrow } from "../../lib/autoGrow";
import { browserStore, draftKey, forget, formKey } from "../../lib/drafts";
import { enterSends, isTouch } from "../../lib/enterSends";
import { refused } from "../../lib/refused";
import { RETRY } from "../chat/ChatParts";
import { QuickReplies } from "../chat/QuickReplies";
import { checkAnswer, SEND_LIMIT_MS } from "../chat/SendRecovery";
import { draftText, editDraft, isTypedDraft, whose, type ChatDraft } from "../chat/useChatSend";
import { DeskName } from "../ticket/DeskName";
import { mockupPath } from "../ticket/formPreview";
import { parseAnswers } from "../ticket/questionForms";
import { QuestionsForm } from "../ticket/QuestionsForm";
import { sendStatus, useUnderway } from "../ticket/startOnce";
import { noteAnswer } from "./answers";
import { MatesContext } from "./ticketWords";
import { keyOf } from "./useAllTickets";

/** `asked`: the user opened it with Answer, so it may take the keyboard. One that comes by itself never does. */
export function AnswerHere({ t, answer, asked = false, onDone }: { t: PageTicket; answer: TicketAnswer; asked?: boolean; onDone?: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const mate = useContext(MatesContext).find((m) => m.bot === t.who);
  /** The last try: the same words again are the same message, which the board takes once. */
  const last = useRef<{ text: string; requestId: string } | null>(null);
  const run: Run = async (act, said, pressed, sent) => {
    setError(null);
    try {
      checkAnswer(await act());
      sent?.();
      noteAnswer(keyOf(t), { id: answer.id, text: said, pressed });
      onDone?.();
      return true;
    } catch (e) {
      // Not now in the start box: nothing changed.
      if (e instanceof NotStarted) return false;
      const no = refused(e as { status?: number; body?: unknown });
      if (no) last.current = null;
      setError(no ? (e as Error).message : pressed ? "The board didn't answer. You can press it again: it won't happen twice." : "This may not have been sent. You can send it again: it won't go in twice.");
      return false;
    }
  };
  const send: Send = (text, said, how, pressed, sent) => {
    if (last.current?.text !== text) last.current = { text, requestId: crypto.randomUUID() };
    const { requestId } = last.current;
    return run(() => api.chat(t.board, answer.ticketId, text, { ...how, answers: answer.id, requestId, signal: AbortSignal.timeout(SEND_LIMIT_MS) }), said, pressed, sent);
  };
  return (
    <DeskName.Provider value={mate?.handle ?? null}>
      <div className="tk-answer" role="group" aria-label={`Answer: ${t.title ?? "ticket"}`}>
        {answer.form ? <Form key={answer.form.key + answer.id} {...{ t, answer, form: answer.form, asked, send, run }} />
          : <WordsBox key={answer.ticketId} {...{ t, answer, asked, send, run }} />}
        {error && <p className="tk-answer-error" role="alert">{error}</p>}
      </div>
    </DeskName.Provider>
  );
}

/** `sent`: it went in; called before `onDone` may close the box. */
type Run = (act: () => Promise<{ id?: string }>, said: string | null, pressed?: true, sent?: () => void) => Promise<boolean>;
type Send = (text: string, said: string, how: { typed: boolean; own?: string }, pressed?: true, sent?: () => void) => Promise<boolean>;

function Form({ t, answer, form, asked, send, run }: {
  t: PageTicket; answer: TicketAnswer; form: NonNullable<TicketAnswer["form"]>; asked: boolean; send: Send; run: Run;
}) {
  const { board } = t, { ticketId } = answer;
  const key = formKey(board, ticketId, form.key);
  const loadMockup = useCallback((m: string) => api.outputText(board, ticketId, mockupPath(m)).catch(() => api.outputText(board, ticketId, m)), [board, ticketId]);
  return (
    <QuestionsForm questions={form.questions} answered={false} disabled={false} quiet={!asked} storageKey={key} loadMockup={loadMockup}
      onSubmit={async (text) => {
        const { answers, note } = parseAnswers(text, form.questions);
        if (await send(text, [...answers, note].map((s) => inWords(s ?? "")).filter(Boolean).join(" · "), { typed: false })) forget(browserStore(), key);
      }}
      onClose={() => run(() => api.closeForm(board, ticketId, answer.id), null)} />
  );
}

/** An answer in the page's one line about it: its pictures are only named. */
function inWords(answer: string) {
  const { text, photos } = splitPhotos(answer);
  const n = photos.length;
  if (!n) return text;
  const named = n > 1 ? `${n} pictures` : "a picture";
  return text ? `${text} (with ${named})` : named;
}

const MAIN = { start: "Start work", retry: "Try again", check: "Try again", tryNow: "Try now" } as const;

/** It asked in plain words, or stopped and goes on after a reply: the quick buttons of its own chat, each through the ticket's own
 *  way to do it, and a box. What is typed is the ticket's own unsent message. */
function WordsBox({ t, answer, asked, send, run }: { t: PageTicket; answer: TicketAnswer; asked: boolean; send: Send; run: Run }) {
  const kept = draftKey(t.board, answer.ticketId);
  const [draft, setDraft] = usePersistentState<ChatDraft>(kept, () => "", (v) => !draftText(v).trim(),
    (v) => typeof v === "string" || isTypedDraft(v) || typeof (v as { suggestion?: unknown })?.suggestion === "string");
  const [sending, setSending] = useState(false);
  /** The main button is on its way. */
  const [pressing, setPressing] = useState(false);
  const busy = useRef(false);
  const box = useRef<HTMLTextAreaElement>(null);
  const text = draftText(draft);
  useLayoutEffect(() => autoGrow(box.current, 6), [text]);
  // A phone's keyboard comes only with a tap on the box.
  useEffect(() => { if (asked && !isTouch()) box.current?.focus({ preventScroll: true }); }, []);
  const words = text.trim();
  const off = !words || uploadTokens(words).length > 0 || sending;
  const go = async () => {
    if (off || busy.current) return;
    busy.current = true;
    setSending(true);
    // In the list the box is gone by the time `setDraft` runs, and its saved words would stay behind as an unsent message.
    const sent = await send(words, words, whose(draft, words), undefined, () => forget(browserStore(), kept));
    busy.current = false;
    setSending(false);
    if (sent) setDraft("");
  };
  const { board } = t, { ticketId, id } = answer;
  const buttons = answer.buttons ?? [];
  const main = buttons.find((b): b is { do: keyof typeof MAIN; oneSession?: true } => b.do in MAIN);
  const says = buttons.flatMap((b) => (b.do === "say" ? [b.text] : []));
  // Pressed in the ticket beside the chat, or in the list.
  const underway = !!useUnderway(board, ticketId);
  const press = async (act: () => Promise<unknown>) => {
    if (busy.current || underway) return;
    busy.current = true;
    setSending(true);
    await act();
    busy.current = false;
    setSending(false);
  };
  const pressMain = (b: NonNullable<typeof main>) => press(async () => {
    setPressing(true);
    const label = MAIN[b.do];
    if (b.do === "retry") await send(RETRY, label, { typed: false }, true);
    else await run(b.do === "check" ? () => api.doneCheck(board, ticketId, "retry", id) : b.do === "tryNow" ? () => api.deskTryNow(board, ticketId, id)
      : async () => {
        await sendStatus(board, { id: ticketId, status: t.status ?? undefined }, "ready", "start", { ...("oneSession" in b && b.oneSession ? { oneSession: true } : {}), answers: id });
        return { id: ticketId };
      }, label, true);
    setPressing(false);
  });
  const quick = buttons.length > 0 && (
    <QuickReplies replies={says} disabled={sending || underway} onTap={(text) => void press(() => send(text, text, { typed: false }))}
      onEdit={(text) => { setDraft({ suggestion: text }); requestAnimationFrame(() => { box.current?.focus(); box.current?.setSelectionRange(text.length, text.length); }); }}
      main={main && <button type="button" className="btn primary" disabled={sending || underway} onClick={() => void pressMain(main)}>{pressing || underway ? "Starting…" : MAIN[main.do]}</button>} />
  );
  if (answer.words === false) return quick || null;
  return (<>
    {quick}
    <form className="tk-reply" onSubmit={(e) => { e.preventDefault(); void go(); }}>
      <textarea ref={box} rows={1} value={text} readOnly={sending} placeholder="Write your answer" aria-label={`Your answer: ${t.title ?? "ticket"}`}
        onChange={(e) => setDraft((d) => editDraft(d, e.target.value))}
        onKeyDown={(e) => { if (enterSends(e)) { e.preventDefault(); void go(); } }} />
      <button type="submit" className={main ? "btn" : "btn primary"} disabled={off}>{sending && !pressing ? "Sending…" : "Send"}</button>
    </form>
  </>);
}
