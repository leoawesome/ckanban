import { useDeskName } from "./DeskName";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Question } from "../../lib/api";
import { autoGrow } from "../../lib/autoGrow";
import { browserStore, forget, loadSaved } from "../../lib/drafts";
import { type Answer, answersMessage, answerText, fresh, parseAnswers, type Progress, signature, startProgress } from "./questionForms";
import { CheckIcon } from "../../components/icons";
import { pickAnswer } from "./formPreview";
import { usePersistentState } from "../../hooks/usePersistentState";
import { enterSends } from "../../lib/enterSends";
import { QuestionText } from "./QuestionText";
import { plainMarkdown } from "./miniMarkdown";
import { usePhone } from "../../hooks/usePhone";
import { reducedMotion } from "../../lib/motion";
import { AUTO_NEXT_MS, autoNext, backStep, nextLabel, nextStep, progressText, segments, sendsOnPick, stepped } from "./formSteps";
import { openInTab, withFit } from "../files/Outputs";
import { QuestionPhotos } from "./QuestionPhotos";
import { questionPhotos } from "./formPhotos";

/** Descriptions longer than this (characters) may be cut to 3 lines, so they get a "More" toggle. */
const LONG_DESC = 140;

/**
 * A free-text answer box: grows to about 6 lines, then scrolls. Enter runs `onEnter`, Shift+Enter adds a new
 * line, and nothing fires while an IME is composing.
 */
function AnswerBox({ value, onChange, onEnter, autoFocus, disabled, placeholder, label, className = "", onFocus, inputRef }: {
  value: string;
  /** Its name for screen readers (the placeholder is only an example and goes away while typing). */
  label: string;
  onChange: (v: string) => void;
  onEnter: () => void;
  autoFocus?: boolean;
  disabled?: boolean;
  placeholder: string;
  className?: string;
  onFocus?: () => void;
  inputRef?: React.MutableRefObject<HTMLTextAreaElement | null>;
}) {
  const ref = useRef<HTMLTextAreaElement | null>(null);
  useLayoutEffect(() => autoGrow(ref.current, 6), [value]);
  return (
    <textarea ref={(el) => { ref.current = el; if (inputRef) inputRef.current = el; }} rows={1} autoFocus={autoFocus} disabled={disabled}
      className={`qother ${className}`} value={value} placeholder={placeholder} aria-label={label} onFocus={onFocus}
      onChange={(e) => onChange(e.target.value)}
      onKeyDown={(e) => {
        if (enterSends(e)) {
          e.preventDefault();
          if (!e.repeat) onEnter();
        }
      }} />
  );
}

/**
 * Claude's interview questions, one at a time (like Claude Code's question picker).
 * Keys: 1-9 pick an option, Enter goes next, Backspace/← goes back when not typing.
 */
export function QuestionsForm({ questions, answered, answer, replaced, closed, replied, disabled: off, onSubmit, onClose, storageKey, onPreview, loadMockup }: {
  questions: Question[];
  answered: boolean;
  /** The message that answered it (its "My answers:" list pairs each question with its answer), when known. */
  answer?: string;
  /** Closed without answering (Skip, or answered in its task's chat). */
  closed?: boolean;
  /** The user typed a chat message instead of answering: shown as "Replied in chat instead", with the questions. */
  replied?: boolean;
  /** Asked again further down (after a board update); same: with the same questions. Its progress lives on there. */
  replaced?: { same: boolean };
  disabled: boolean;
  /** Sends the answers; while its promise is pending the form can't send again (a double tap sends once). */
  onSubmit: (text: string) => void | Promise<unknown>;
  /** Skip: closes the form without answering (Claude's next turn is told it was skipped); omit to not offer it. */
  onClose?: () => void | Promise<unknown>;
  /** Open an option's mockup (file name in outputs/mockups) of question `step` elsewhere; used when loadMockup is omitted. */
  onPreview?: (mockup: string, step: number) => void;
  /** An option's mockup HTML: its Preview opens it inside the form, with Open full size (a new tab). */
  loadMockup?: (mockup: string) => Promise<string>;
  /** Where to keep unsent progress so it survives leaving the ticket; omit to not save. */
  storageKey?: string;
}) {
  const { who, Who } = useDeskName();
  const sig = signature(questions);
  const key = answered || replaced || closed || replied ? null : storageKey ?? null;
  // Progress saved for this form, or for the earlier form it asks again (same key), carried over question by question.
  const [progress, setProgress] = usePersistentState<Progress>(
    key,
    () => startProgress(questions, key ? loadSaved<Progress>(browserStore(), key) : null),
    (p) => JSON.stringify(p) === JSON.stringify(fresh(questions)),
    (p) => p?.sig === sig && Array.isArray(p.answers) && p.answers.length === questions.length,
  );
  const { answers, step, note } = progress;
  // A pick-one tap on the phone moves on after a moment; any other step change cancels that.
  const autoTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(autoTimer.current), []);
  const setStep = (n: number) => {
    clearTimeout(autoTimer.current);
    setProgress((p) => ({ ...p, step: n }));
  };
  const setNote = (v: string) => setProgress((p) => ({ ...p, note: v }));
  const setAnswers = (fn: (arr: Answer[]) => Answer[]) => setProgress((p) => ({ ...p, answers: fn(p.answers) }));

  // Repeated questions share the first form’s key. Keep it through the pending reply.
  const progressKey = useRef(key);
  useEffect(() => {
    if (key) progressKey.current = key;
    if ((answered || closed || replied) && storageKey) forget(browserStore(), progressKey.current ?? storageKey);
  }, [answered, closed, replied, storageKey, key]);
  const root = useRef<HTMLDivElement>(null);
  const total = questions.length;
  // Phone, two or more questions: one question per step with a progress bar, then "Check your answers".
  const steps = stepped(usePhone(), total);
  const summary = step >= total;
  const q = questions[Math.min(step, total - 1)];
  const a = answers[Math.min(step, total - 1)];

  const shownStep = useRef(step);
  useEffect(() => {
    if (!answered && !replaced && !closed && !replied) root.current?.focus({ preventScroll: true });
    // A step on the phone can be shorter than the one before: bring the card's top back into view if it went above.
    const el = root.current;
    const log = el?.closest(".chat-log");
    if (steps && el && log && shownStep.current !== step && el.getBoundingClientRect().top < log.getBoundingClientRect().top) {
      el.scrollIntoView({ block: "start", behavior: reducedMotion() ? "auto" : "smooth" });
    }
    shownStep.current = step;
  }, [step, answered, !!replaced, closed, replied]);

  // Options whose whole description the user opened ("step:label"); only on screen, not saved.
  const [readMore, setReadMore] = useState<Set<string>>(() => new Set());
  const toggleMore = (k: string) => setReadMore((cur) => {
    const next = new Set(cur);
    if (next.has(k)) next.delete(k); else next.add(k);
    return next;
  });

  // The mockup shown inside the form ("step:label"), and the HTML loaded per mockup file (or why it couldn't load).
  const [mockOpen, setMockOpen] = useState<string | null>(null);
  const [mockHtml, setMockHtml] = useState<Record<string, { html?: string; error?: string }>>({});
  const toggleMock = (k: string, mockup: string) => {
    setMockOpen((cur) => (cur === k ? null : k));
    if (mockHtml[mockup] || !loadMockup) return;
    setMockHtml((m) => ({ ...m, [mockup]: {} }));
    loadMockup(mockup).then((html) => setMockHtml((m) => ({ ...m, [mockup]: { html } })))
      .catch((e: Error) => setMockHtml((m) => ({ ...m, [mockup]: { error: e.message } })));
  };

  const update = (i: number, fn: (a: Answer) => Answer) => setAnswers((arr) => arr.map((x, j) => (j === i ? fn(x) : x)));

  const pick = (label: string) => {
    // One question, one answer, nothing typed: the pick is the whole answer, so it sends at once.
    if (sendsOnPick(total, q.multiSelect, a.other)) {
      const picked = pickAnswer(a, label, false);
      update(step, () => picked);
      return send(answers.map((x, j) => (j === step ? picked : x)));
    }
    update(step, (x) => pickAnswer(x, label, q.multiSelect));
    if (!steps) return;
    const to = autoNext(step, total, q.multiSelect, pickAnswer(a, label, q.multiSelect), label);
    if (to === null) return;
    clearTimeout(autoTimer.current);
    autoTimer.current = setTimeout(() => setProgress((p) => ({ ...p, step: to })), reducedMotion() ? 0 : AUTO_NEXT_MS);
  };

  // "Or type your own" is a text field: typing in it (or going back into it with text) makes it the answer; on a
  // one-answer question that clears the picked option, and picking an option sets the typed text aside.
  const otherRef = useRef<HTMLTextAreaElement | null>(null);
  const typeOther = (v: string) =>
    update(step, (x) => ({ ...x, other: v, otherOn: !!v.trim(), picked: q.multiSelect || !v.trim() ? x.picked : [] }));
  const focusOther = () =>
    update(step, (x) => (x.other.trim() && !x.otherOn ? { ...x, otherOn: true, picked: q.multiSelect ? x.picked : [] } : x));

  // A send in flight: the buttons and keys are off until it is done (the ref also stops a second tap in the same tick).
  const [sending, setSending] = useState(false);
  const sendingRef = useRef(false);
  const disabled = off || sending;
  const close = () => {
    if (sendingRef.current || disabled || !onClose) return;
    sendingRef.current = true;
    setSending(true);
    void Promise.resolve().then(() => onClose()).catch(() => {}).finally(() => {
      sendingRef.current = false;
      setSending(false);
    });
  };
  const send = (with_: Answer[] = answers) => {
    if (sendingRef.current || disabled) return;
    sendingRef.current = true;
    setSending(true);
    void Promise.resolve().then(() => onSubmit(answersMessage(questions, with_, note))).catch(() => {}).finally(() => {
      sendingRef.current = false;
      setSending(false);
    });
  };

  const next = () => (step < total - 1 || (total > 1 && step === total - 1) ? setStep(step + 1) : send());

  if (replaced) {
    return (
      <div className="qcard answered replaced">
        <div className="qcard-head"><span className="qcard-title muted">{replaced.same ? "Asked again below" : "Replaced by newer questions below"}</span></div>
      </div>
    );
  }

  if (closed) {
    return (
      <div className="qcard answered replaced closed">
        <div className="qcard-head"><span className="qcard-title">Skipped</span></div>
      </div>
    );
  }

  if (replied) return <AnsweredCard questions={questions} replied />;
  if (answered) return <AnsweredCard questions={questions} answer={answer} />;

  const onKey = (e: React.KeyboardEvent) => {
    const { tagName } = e.target as HTMLElement;
    if (tagName === "INPUT" || tagName === "TEXTAREA") return;
    // A held Enter can follow focus from Change to the card or activate Send again after a failure.
    if (e.key === "Enter" && e.repeat) {
      e.preventDefault();
      return;
    }
    if (disabled) return;
    if (!summary && /^[1-9]$/.test(e.key)) {
      const opt = q.options[Number(e.key) - 1];
      if (opt) pick(opt.label);
      else if (Number(e.key) === q.options.length + 1) {
        e.preventDefault(); // the digit isn't typed into the field it moves to
        otherRef.current?.focus();
      }
    } else if (e.key === "Enter" && e.target === e.currentTarget) {
      e.preventDefault();
      if (summary) send(); else next();
    } else if ((e.key === "ArrowLeft" || e.key === "Backspace") && step > 0) {
      e.preventDefault();
      setStep(step - 1);
    }
  };

  return (
    <div className={`qcard${steps ? " stepped" : ""}`} ref={root} tabIndex={-1} onKeyDown={onKey}>
      <div className="qcard-head">
        <span className="qcard-title">{Who} has {total} question{total > 1 ? "s" : ""}</span>
        {steps && <span className="muted small qprog-text">{progressText(step, total)}</span>}
        {total > 1 && !steps && <span className="qsteps" aria-label={`Step ${Math.min(step + 1, total)} of ${total}`}>
          {questions.map((_, i) => (
            <button key={i} className={`qstep ${i === step ? "on" : ""} ${i < step || summary ? "done" : ""}`}
              onClick={() => setStep(i)} aria-label={`Question ${i + 1}`} aria-current={i === step && !summary ? "step" : undefined}><span className="qstep-dot" aria-hidden /></button>
          ))}
          <span className="muted small">{summary ? "Review" : `${step + 1} / ${total}`}</span>
        </span>}
      </div>
      {steps && (
        <div className="qprog" role="progressbar" aria-label="Questions answered" aria-valuemin={0} aria-valuemax={total} aria-valuenow={Math.min(step, total)}
          aria-valuetext={summary ? "Check your answers" : `Question ${step + 1} of ${total}`}>
          {segments(step, total).map((s, i) => <i key={i} className={s} />)}
        </div>
      )}

      {!summary ? (
        <div className="qbody">
          <div className="qhead">
            <div className="qquestion"><QuestionText as="span" text={q.question} />{q.multiSelect && <span className="muted small"> · pick any</span>}</div>
            <QuestionPhotos key={`photos-${step}`} photos={questionPhotos(q.images)} />
            {q.context?.trim() && (
              <details key={`ctx-${step}`} className="qcontext"><summary>Details</summary><QuestionText text={q.context} /></details>
            )}
          </div>
          <div className="qopts" role={q.multiSelect ? "group" : "radiogroup"}>
            {q.options.map((o, i) => {
              const on = a.picked.includes(o.label);
              // A long description is cut to 3 lines; "More" opens it without picking the option.
              const long = !!o.description && o.description.length > LONG_DESC;
              const read = on || readMore.has(`${step}:${o.label}`);
              const option = (
                <button key={o.label} type="button" disabled={disabled}
                  className={`qopt ${on ? "on" : ""}${read ? " read" : ""} ${q.multiSelect ? "multi" : ""}`}
                  role={q.multiSelect ? "checkbox" : "radio"} aria-checked={on} onClick={() => pick(o.label)}>
                  <span className="qmark" aria-hidden>{q.multiSelect && on && <CheckIcon size={12} strokeWidth={2.2} />}</span>
                  <span className="qtext">
                    <span className="qlabel">
                      {o.label}
                      {o.recommended && <span className="qrec">Recommended</span>}
                    </span>
                    {o.description && <QuestionText as="span" className="qdesc" links={false} text={o.description} title={plainMarkdown(o.description)} />}
                  </span>
                  <kbd className="qkey">{i + 1}</kbd>
                </button>
              );
              const more = long && !on && (
                <button type="button" className="qmore link-btn" aria-expanded={read}
                  aria-label={`${read ? "Less" : "More"} about ${plainMarkdown(o.label)}`} onClick={() => toggleMore(`${step}:${o.label}`)}>
                  {read ? "Less" : "More"}
                </button>
              );
              // A sibling, not inside the option: previewing must not pick it. Progress is saved, so leaving for the Outputs tab keeps it.
              if (more && !(o.mockup && onPreview)) return <div key={o.label} className="qopt-more">{option}{more}</div>;
              if (o.mockup && loadMockup) {
                const k = `${step}:${o.label}`;
                const shown = mockOpen === k;
                const m = mockHtml[o.mockup];
                return (
                  <div key={o.label} className="qopt-row">
                    {option}
                    <button type="button" className={`qpreview${shown ? " on" : ""}`} aria-expanded={shown}
                      aria-label={`${shown ? "Hide" : "Show"} the mockup for ${plainMarkdown(o.label)}`} onClick={() => toggleMock(k, o.mockup!)}>
                      {shown ? "Hide" : "Preview"}
                    </button>
                    {more}
                    {shown && (
                      <div className="qmock">
                        <div className="qmock-head">
                          <span className="muted small">Mockup</span>
                          <button type="button" className="link-btn small" disabled={m?.html === undefined}
                            onClick={() => m?.html !== undefined && openInTab(o.mockup!, m.html)}>Open full size</button>
                        </div>
                        {m?.html !== undefined
                          ? <iframe className="qmock-frame" sandbox="allow-scripts" srcDoc={withFit(m.html)} title={`Mockup: ${plainMarkdown(o.label)}`} />
                          : <div className="qmock-note muted small">{m?.error ? `Couldn't load the mockup: ${m.error}` : "Loading the mockup…"}</div>}
                      </div>
                    )}
                  </div>
                );
              }
              return o.mockup && onPreview ? (
                <div key={o.label} className="qopt-row">
                  {option}
                  <button type="button" className="qpreview" title={`Preview ${o.mockup} in the Outputs tab`} onClick={() => onPreview(o.mockup!, step)}>
                    Preview
                  </button>
                  {more}
                </div>
              ) : option;
            })}
            <AnswerBox key={step} value={a.other} disabled={disabled} className={a.otherOn ? "on" : ""} inputRef={otherRef}
              placeholder="Or type your own" label="Your own answer" onFocus={focusOther} onChange={typeOther} onEnter={next} />
          </div>
        </div>
      ) : steps ? (
        <div className="qbody">
          <div className="qquestion">Check your answers</div>
          <ul className="qcheck">
            {questions.map((qq, i) => (
              <li key={i}>
                <span className="qcheck-q">{plainMarkdown(qq.question)}</span>
                <span className="qcheck-a">{answerText(answers[i])}</span>
                <button type="button" className="link-btn qcheck-change" onClick={() => setStep(i)}
                  aria-label={`Change your answer to: ${plainMarkdown(qq.question)}`}>Change</button>
              </li>
            ))}
          </ul>
          <AnswerBox value={note} onChange={setNote} onEnter={send} disabled={disabled}
            placeholder={`Anything else ${who} should know? (optional)`} label={`Anything else ${who} should know (optional)`} />
        </div>
      ) : (
        <div className="qbody">
          <ol className="qsummary">
            {questions.map((qq, i) => (
              <li key={i}>
                <button className="link-btn" onClick={() => setStep(i)}>{plainMarkdown(qq.question)}</button>
                <span>{answerText(answers[i])}</span>
              </li>
            ))}
          </ol>
          <AnswerBox value={note} onChange={setNote} onEnter={send} disabled={disabled}
            placeholder={`Anything else ${who} should know? (optional)`} label={`Anything else ${who} should know (optional)`} />
        </div>
      )}

      <div className="qfoot">
        <button className="btn ghost small qback" disabled={step === 0} onClick={() => setStep(backStep(step))}>Back</button>
        {onClose && (
          <button className="btn ghost small qclose" disabled={disabled} onClick={close}
            title={`Skip without answering: ${who} stops waiting on you, and is told you skipped it the next time it works`}>Skip</button>
        )}
        <span className="muted small qhint">{summary ? "Enter to send" : sendsOnPick(total, q.multiSelect, a.other) ? "1-9 to pick and send" : "1-9 to pick · Enter for next"}</span>
        {summary || total === 1 ? (
          <button className="btn primary small qmain" disabled={disabled} onClick={() => send()}>{sending ? "Sending…" : total === 1 ? "Send answer" : "Send answers"}</button>
        ) : steps ? (
          <button className="btn primary small qmain" disabled={disabled} onClick={() => setStep(nextStep(step, total))}>{nextLabel(a)}</button>
        ) : (
          <button className="btn primary small qmain" disabled={disabled} onClick={next}>{step === total - 1 ? "Review →" : "Next →"}</button>
        )}
      </div>
    </div>
  );
}

/**
 * An answered form: each question in bold, the user's answer under it, and its Details folded as on the open form.
 * replied: the user typed a chat message instead, so the questions show without answers under a muted title.
 */
function AnsweredCard({ questions, answer, replied }: { questions: Question[]; answer?: string; replied?: boolean }) {
  const { answers, note } = answer ? parseAnswers(answer, questions) : { answers: questions.map(() => null), note: "" };
  const total = questions.length;
  return (
    <div className={`qcard answered${replied ? " replied" : ""}`}>
      <div className="qcard-head">
        {replied ? <span className="qcard-title">Replied in chat instead</span>
          : <span className="qcard-title"><CheckIcon size={12} strokeWidth={2.2} /> Answered {total} question{total > 1 ? "s" : ""}</span>}
      </div>
      <ol className="qanswered">
        {questions.map((q, i) => (
          <li key={i}>
            <div className="qa-q"><QuestionText as="span" text={q.question} /></div>
            <QuestionPhotos photos={questionPhotos(q.images)} />
            {answers[i] && <div className="qa-a">{answers[i]}</div>}
            {q.context?.trim() && (
              <details className="qcontext"><summary>Details</summary><QuestionText text={q.context} /></details>
            )}
          </li>
        ))}
      </ol>
      {note && <div className="qa-note"><span className="muted">Also: </span>{note}</div>}
    </div>
  );
}
