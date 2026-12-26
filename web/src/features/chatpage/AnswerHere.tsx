// A ticket's question where the ticket is named: the ticket's own form, or a box for words. The answer goes to the ticket's
// chat the way the form there sends it; no teammate passes it on.
import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { usePersistentState } from "../../hooks/usePersistentState";
import { api, type PageTicket, type TicketAnswer } from "../../lib/api";
import { uploadTokens } from "../../lib/attachText";
import { autoGrow } from "../../lib/autoGrow";
import { browserStore, draftKey, forget, formKey } from "../../lib/drafts";
import { enterSends, isTouch } from "../../lib/enterSends";
import { refused } from "../../lib/refused";
import { checkAnswer, SEND_LIMIT_MS } from "../chat/SendRecovery";
import { draftText, editDraft, isTypedDraft, whose, type ChatDraft } from "../chat/useChatSend";
import { DeskName } from "../ticket/DeskName";
import { mockupPath } from "../ticket/formPreview";
import { parseAnswers } from "../ticket/questionForms";
import { QuestionsForm } from "../ticket/QuestionsForm";
import { noteAnswer } from "./answers";
import { MatesContext } from "./ticketWords";
import { keyOf } from "./useAllTickets";

/** `asked`: the user opened it with Answer, so it may take the keyboard. One that comes by itself never does. */
export function AnswerHere({ t, answer, asked = false, onDone }: { t: PageTicket; answer: TicketAnswer; asked?: boolean; onDone?: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const mate = useContext(MatesContext).find((m) => m.bot === t.who);
  /** The last try: the same words again are the same message, which the board takes once. */
  const last = useRef<{ text: string; requestId: string } | null>(null);
  const run = async (act: () => Promise<{ id?: string }>, said: string | null) => {
    setError(null);
    try {
      checkAnswer(await act());
      noteAnswer(keyOf(t), { id: answer.id, text: said });
      onDone?.();
      return true;
    } catch (e) {
      const no = refused(e as { status?: number; body?: unknown });
      if (no) last.current = null;
      setError(no ? (e as Error).message : "This may not have been sent. You can send it again: it won't go in twice.");
      return false;
    }
  };
  const send = (text: string, said: string, how: { typed: boolean; own?: string }) => {
    if (last.current?.text !== text) last.current = { text, requestId: crypto.randomUUID() };
    const { requestId } = last.current;
    return run(() => api.chat(t.board, answer.ticketId, text, { ...how, answers: answer.id, requestId, signal: AbortSignal.timeout(SEND_LIMIT_MS) }), said);
  };
  return (
    <DeskName.Provider value={mate?.handle ?? null}>
      <div className="tk-answer" role="group" aria-label={`Answer: ${t.title ?? "ticket"}`}>
        {answer.form ? <Form key={answer.form.key + answer.id} {...{ t, answer, form: answer.form, asked, send, run }} />
          : <WordsBox key={answer.ticketId} {...{ t, answer, asked, send }} />}
        {error && <p className="tk-answer-error" role="alert">{error}</p>}
      </div>
    </DeskName.Provider>
  );
}

type Send = (text: string, said: string, how: { typed: boolean; own?: string }) => Promise<boolean>;

function Form({ t, answer, form, asked, send, run }: {
  t: PageTicket; answer: TicketAnswer; form: NonNullable<TicketAnswer["form"]>; asked: boolean; send: Send;
  run: (act: () => Promise<{ id?: string }>, said: string | null) => Promise<boolean>;
}) {
  const { board } = t, { ticketId } = answer;
  const key = formKey(board, ticketId, form.key);
  const loadMockup = useCallback((m: string) => api.outputText(board, ticketId, mockupPath(m)).catch(() => api.outputText(board, ticketId, m)), [board, ticketId]);
  return (
    <QuestionsForm questions={form.questions} answered={false} disabled={false} quiet={!asked} storageKey={key} loadMockup={loadMockup}
      onSubmit={async (text) => {
        const { answers, note } = parseAnswers(text, form.questions);
        if (await send(text, [...answers, note].filter(Boolean).join(" · "), { typed: false })) forget(browserStore(), key);
      }}
      onClose={() => run(() => api.closeForm(board, ticketId, answer.id), null)} />
  );
}

/** It asked in plain words, or stopped and goes on after a reply. What is typed is the ticket's own unsent message. */
function WordsBox({ t, answer, asked, send }: { t: PageTicket; answer: TicketAnswer; asked: boolean; send: Send }) {
  const [draft, setDraft] = usePersistentState<ChatDraft>(draftKey(t.board, answer.ticketId), () => "", (v) => !draftText(v).trim(),
    (v) => typeof v === "string" || isTypedDraft(v) || typeof (v as { suggestion?: unknown })?.suggestion === "string");
  const [sending, setSending] = useState(false);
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
    const sent = await send(words, words, whose(draft, words));
    busy.current = false;
    setSending(false);
    if (sent) setDraft("");
  };
  return (
    <form className="tk-reply" onSubmit={(e) => { e.preventDefault(); void go(); }}>
      <textarea ref={box} rows={1} value={text} readOnly={sending} placeholder="Write your answer" aria-label={`Your answer: ${t.title ?? "ticket"}`}
        onChange={(e) => setDraft((d) => editDraft(d, e.target.value))}
        onKeyDown={(e) => { if (enterSends(e)) { e.preventDefault(); void go(); } }} />
      <button type="submit" className="btn primary" disabled={off}>{sending ? "Sending…" : "Send"}</button>
    </form>
  );
}
