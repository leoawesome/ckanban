import { useDeskName } from "./DeskName";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { Question } from "../../lib/api";
import { splitPhotos } from "../../lib/attachText";
import { browserStore, forget, loadSaved } from "../../lib/drafts";
import { AnswerBox, type BoxPictures } from "./AnswerBox";
import { dropPictures, HERE, movePictures, useFormPictures } from "./formPictures";
import { type Answer, answersMessage, answerText, carriedProgress, fresh, hasOwn, parseAnswers, type Progress, startProgress } from "./questionForms";
import { FormError } from "../../components/formParts";
import { CheckIcon } from "../../components/icons";
import { keyboardTaken } from "./formKeyboard";
import { markAnswer, mockupOptions, pickAnswer, pickButton, withoutPhoto, withPhoto, wordsOn } from "./formPreview";
import { dropMark, marksIn, saveMark } from "../files/mockParts";
import { MockupViewer } from "./MockupViewer";
import { usePersistentState } from "../../hooks/usePersistentState";
import { QuestionText } from "./QuestionText";
import { plainMarkdown } from "./miniMarkdown";
import { usePhone } from "../../hooks/usePhone";
import { reducedMotion } from "../../lib/motion";
import { AUTO_GUARD_MS, AUTO_NEXT_MS, autoNext, backStep, keyHint, nextLabel, nextStep, progressText, segments, sendsOnPick, stepped } from "./formSteps";
import { QuestionPhotos } from "./QuestionPhotos";
import { questionPhotos } from "./formPhotos";

/**
 * Claude's interview questions, one at a time (like Claude Code's question picker).
 * Keys: 1-9 pick an option, ↑/↓ move between the answers without picking, Enter goes next, Backspace/← goes back when
 * not typing.
 */
export function QuestionsForm({ questions, answered, answer, replaced, closed, skipped, onReopen, why, replied, disabled: off, onSubmit, onClose, storageKey, earlier, onPreview, loadMockup, quiet }: {
  questions: Question[];
  answered: boolean;
  /** The message that answered it (its "My answers:" list pairs each question with its answer), when known. */
  answer?: string;
  /** Closed without answering (Skip, or answered in its task's chat). */
  closed?: boolean;
  /** The user closed it (Skip): what they picked and typed stays saved, for when it comes back. */
  skipped?: boolean;
  /** Answer after all: brings the skipped form back; omit once anything has moved on since. */
  onReopen?: () => void | Promise<unknown>;
  /** Closed by the AI that asked (close_question): why, shown as "No longer needed: <why>" with the questions folded under it. */
  why?: string;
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
  /** An option's mockup HTML: its Preview opens it in a pop-up over the page (MockupViewer). */
  loadMockup?: (mockup: string) => Promise<string>;
  /** Where to keep unsent progress so it survives leaving the ticket; omit to not save. */
  storageKey?: string;
  /** The form before this one, which the user answered with a typed message: his own picks there are filled in here. */
  earlier?: { key: string; questions: Question[] };
  /** Never takes the keyboard when it arrives: it stands among other things (the Chat page). */
  quiet?: boolean;
}) {
  const { who, Who } = useDeskName();
  const ids = useId();
  const key = answered || replaced || closed || replied ? null : storageKey ?? null;
  // Progress saved for this form, or for the earlier form it asks again (same key), carried over question by question.
  const [progress, setProgress] = usePersistentState<Progress>(
    key,
    () => {
      const saved = key ? loadSaved<Progress>(browserStore(), key) : null;
      return key && !saved && earlier ? carriedProgress(questions, earlier.questions, loadSaved<Progress>(browserStore(), earlier.key)) : startProgress(questions, saved);
    },
    (p) => JSON.stringify(p) === JSON.stringify(fresh(questions)),
    (p) => startProgress(questions, p) === p,
  );
  const { answers, step, note } = progress;
  // A pick in a form of several questions moves on after a moment (autoNext); any other step change cancels that.
  const autoTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(autoTimer.current), []);
  // When it last moved on by itself. A tap on the main button, or Enter on the form, right after was meant for the
  // step before: it does nothing. The button doesn't look off meanwhile, which would flicker. The user's own step ends the wait.
  const jumpedAt = useRef(-Infinity);
  const unlessJumped = (act: () => void) => () => { if (performance.now() - jumpedAt.current >= AUTO_GUARD_MS) act(); };
  // The question shown was opened from Review (Change): a pick, or Next, goes back there. Any other step ends that, and a reload.
  const [fromReview, setFromReview] = useState(false);
  const setStep = (n: number, change = false) => {
    clearTimeout(autoTimer.current);
    jumpedAt.current = -Infinity;
    setFromReview(change);
    setProgress((p) => ({ ...p, step: n }));
  };
  const setNote = (v: string) => setProgress((p) => ({ ...p, note: v }));
  // Pictures on their way into an answer: they go on while the user is elsewhere (formPictures.ts).
  const pics = useFormPictures(answered || replaced || closed || replied ? null : key ?? HERE + ids, questions,
    (at, src, shown) => setProgress((p) => withPhoto(p, questions, at, src, shown)));
  /** The pictures of question `at`'s box (-1: the note's). shown: the design on screen, in the mockup pop-up. */
  const picturesOf = (at: number, shown?: string): BoxPictures => ({
    photos: (at < 0 ? progress.photos : answers[at].photos) ?? [], ...pics.of(at), cancel: pics.cancel,
    add: (files) => { clearTimeout(autoTimer.current); pics.add(at, files, shown); },
    remove: (src) => setProgress((p) => withoutPhoto(p, questions, at, src)),
  });
  const setAnswers = (fn: (arr: Answer[]) => Answer[]) => setProgress((p) => ({ ...p, answers: fn(p.answers) }));

  // Repeated questions share the first form’s key. Keep it through the pending reply.
  const progressKey = useRef(key);
  useEffect(() => {
    if (key) progressKey.current = key;
    // Picks and words not sent yet stay when the AI took the form back: the folded form shows them.
    // After a typed message they wait for the form that asks again (carriedProgress).
    // After Skip they wait for "Answer after all" (drafts.ts drops old ones).
    if ((answered || (closed && !why && !skipped)) && storageKey) {
      forget(browserStore(), progressKey.current ?? storageKey);
      dropPictures(progressKey.current ?? storageKey);
    }
  }, [answered, closed, why, skipped, storageKey, key]);
  // Taken over, and saved under this form's own key by now: a form put back to how it came doesn't fetch them again.
  const taken = key ? earlier?.key : undefined;
  useEffect(() => {
    if (!taken) return;
    movePictures(taken, key!);
    forget(browserStore(), taken);
  }, [taken]);
  const root = useRef<HTMLDivElement>(null);
  const total = questions.length;
  // Phone, two or more questions: one question per step with a progress bar, then "Check your answers".
  const steps = stepped(usePhone(), total);
  const summary = step >= total;
  const q = questions[Math.min(step, total - 1)];
  const a = answers[Math.min(step, total - 1)];

  const shownStep = useRef(step);
  useEffect(() => {
    // It takes the keyboard on every move of its own; when it arrives, only if nobody is using it.
    const open = !answered && !replaced && !closed && !replied;
    if (open && root.current && (shownStep.current !== step || (!quiet && !keyboardTaken(root.current)))) root.current.focus({ preventScroll: true });
    // A step on the phone can be shorter than the one before: bring the card's top back into view if it went above.
    const el = root.current;
    const log = el?.closest(".chat-log");
    if (steps && el && log && shownStep.current !== step && el.getBoundingClientRect().top < log.getBoundingClientRect().top) {
      el.scrollIntoView({ block: "start", behavior: reducedMotion() ? "auto" : "smooth" });
    }
    shownStep.current = step;
  }, [step, answered, !!replaced, closed, replied]);

  // The mockup pop-up: which of this question's options with a mockup it opened on (null: closed).
  const [mockAt, setMockAt] = useState<number | null>(null);
  const mocks = mockupOptions(q);
  const openMock = (label: string) => {
    clearTimeout(autoTimer.current); // a tap on an option just before: the form must not move on under the pop-up
    setMockAt(mocks.findIndex((o) => o.label === label));
  };

  const update = (i: number, fn: (a: Answer) => Answer) => setAnswers((arr) => arr.map((x, j) => (j === i ? fn(x) : x)));

  /** This question has a picture, or one on its way. */
  const uploadsHere = !summary && pics.of(step).uploads.length > 0;
  const pictures = !!a.photos?.length || uploadsHere;
  const pick = (label: string) => {
    // One question, one answer, nothing typed and no picture: the pick is the whole answer, so it sends at once.
    if (sendsOnPick(total, q.multiSelect, a.other, pictures)) {
      const picked = pickAnswer(a, label, false);
      update(step, () => picked);
      return send(answers.map((x, j) => (j === step ? picked : x)));
    }
    update(step, (x) => pickAnswer(x, label, q.multiSelect));
    if (total === 1 || uploadsHere) return;
    const to = autoNext(step, total, q.multiSelect, pickAnswer(a, label, q.multiSelect), label, fromReview);
    if (to === null) return;
    clearTimeout(autoTimer.current);
    autoTimer.current = setTimeout(() => {
      setStep(to);
      jumpedAt.current = performance.now();
    }, reducedMotion() ? 0 : AUTO_NEXT_MS);
  };

  // "Or type your own": the words are part of the answer while they stand there (typeAnswer, pickAnswer). Typing also
  // stops a move to the next question that a tap just before started.
  const otherRef = useRef<HTMLTextAreaElement | null>(null);
  // `shown`: typed in the mockup pop-up, on this design (markAnswer, wordsOn).
  const typeOther = (v: string, shown?: string) => {
    clearTimeout(autoTimer.current);
    // A comment whose line was changed by hand becomes plain words.
    update(step, (x) => wordsOn(markAnswer(x, { other: v, marks: marksIn({ other: v, marks: x.marks }) }, q.multiSelect, shown), shown));
  };

  // A send in flight: the buttons and keys are off until it is done (the ref also stops a second tap in the same tick).
  const [sending, setSending] = useState(false);
  const sendingRef = useRef(false);
  const disabled = off || sending;
  // The answer or field with the keyboard is switched off: the browser would drop the focus on the page, where an arrow
  // changes ticket. The form keeps it.
  useLayoutEffect(() => {
    if (disabled && root.current?.contains(document.activeElement) && document.activeElement!.matches(":disabled")) {
      root.current.focus({ preventScroll: true });
    }
  }, [disabled]);
  /** Skip, or its way back: one press at a time. */
  const once = (act?: () => void | Promise<unknown>) => {
    if (sendingRef.current || disabled || !act) return;
    sendingRef.current = true;
    setSending(true);
    void Promise.resolve().then(() => act()).catch(() => {}).finally(() => {
      sendingRef.current = false;
      setSending(false);
    });
  };
  const send = (with_: Answer[] = answers) => {
    if (sendingRef.current || disabled || pics.uploading) return;
    sendingRef.current = true;
    setSending(true);
    void Promise.resolve().then(() => onSubmit(answersMessage(questions, with_, note, progress.photos))).catch(() => {}).finally(() => {
      sendingRef.current = false;
      setSending(false);
    });
  };

  const next = () => {
    if (total === 1) return send();
    setStep(nextStep(step, total, fromReview));
    // Back on Review the main button sends: a second press of Next isn't meant for it.
    if (fromReview) jumpedAt.current = performance.now();
  };

  if (replaced) {
    return (
      <div className="qcard answered replaced">
        <div className="qcard-head"><span className="qcard-title muted">{replaced.same ? "Asked again below" : "Replaced by newer questions below"}</span></div>
      </div>
    );
  }

  if (closed && why) {
    const kept = loadSaved<Progress>(browserStore(), progressKey.current ?? storageKey ?? "");
    return <SettledCard questions={questions} why={why} unsent={kept ? startProgress(questions, kept) : undefined} />;
  }
  if (closed) {
    return (
      <div className="qcard answered replaced closed">
        <div className="qcard-head">
          <span className="qcard-title">Skipped</span>
          {onReopen && <button className="btn ghost small" disabled={disabled} onClick={() => once(onReopen)}>Answer after all</button>}
        </div>
      </div>
    );
  }

  if (replied) return <AnsweredCard questions={questions} replied />;
  if (answered) return <AnsweredCard questions={questions} answer={answer} />;

  /** Plain ↑/↓: to the answer (or "Or type your own") above or below the focus. At the ends it stays, and the page may scroll. */
  const onArrow = (e: React.KeyboardEvent) => {
    const from = e.target as HTMLElement;
    if (from.tagName === "INPUT" || (from.tagName === "TEXTAREA" && (summary || from !== otherRef.current || e.key === "ArrowDown" || a.other || e.nativeEvent.isComposing))) return;
    e.stopPropagation(); // never to the ticket panel, where it opens another ticket
    if (sending) e.preventDefault();
    if (disabled || summary) return;
    const stops = [...e.currentTarget.querySelectorAll<HTMLElement>(".qopts .qopt, .qopts .qother")];
    const down = e.key === "ArrowDown";
    // From the form itself: the first or the last. From a Preview, a link or a button of the form: the nearest one that way.
    const isPast = (el: HTMLElement) => !!(from.compareDocumentPosition(el) & (down ? Node.DOCUMENT_POSITION_FOLLOWING : Node.DOCUMENT_POSITION_PRECEDING));
    const to = from === e.currentTarget ? stops.at(down ? 0 : -1) : down ? stops.find(isPast) : stops.findLast(isPast);
    if (!to) return;
    e.preventDefault();
    to.focus();
  };

  const onKey = (e: React.KeyboardEvent) => {
    if ((e.key === "ArrowUp" || e.key === "ArrowDown") && !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) return onArrow(e);
    const { tagName } = e.target as HTMLElement;
    if (tagName === "INPUT" || tagName === "TEXTAREA") return;
    // A held Enter can follow focus from Change to the card or activate Send again after a failure.
    if (e.key === "Enter" && e.repeat) {
      e.preventDefault();
      return;
    }
    // ⌘⇧Enter / Ctrl+Shift+Enter is the ticket's own shortcut (TicketDrawer): it doesn't answer the form too.
    if (e.key === "Enter" && e.shiftKey && (e.metaKey || e.ctrlKey)) return;
    if (disabled) return;
    if (!summary && /^[1-9]$/.test(e.key)) {
      if (e.repeat) return; // held down, it would run through the questions
      const opt = q.options[Number(e.key) - 1];
      if (opt) pick(opt.label);
      else if (Number(e.key) === q.options.length + 1) {
        e.preventDefault(); // the digit isn't typed into the field it moves to
        otherRef.current?.focus();
      }
    } else if (e.key === "Enter" && e.target === e.currentTarget) {
      e.preventDefault();
      unlessJumped(summary ? send : next)();
    } else if ((e.key === "ArrowLeft" || e.key === "Backspace") && step > 0) {
      e.preventDefault();
      setStep(step - 1);
    }
  };

  return (
    <div className={`qcard${steps ? " stepped" : ""}`} ref={root} tabIndex={-1} role="group" aria-labelledby={`${ids}-title`} onKeyDown={onKey}>
      <div className="qcard-head">
        <span id={`${ids}-title`} className="qcard-title">{Who} has {total} question{total > 1 ? "s" : ""}</span>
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
            <div className="qquestion"><span id={`${ids}-question`}><QuestionText as="span" text={q.question} /></span>{q.multiSelect && <span className="muted small"> · pick any</span>}</div>
            <QuestionPhotos key={`photos-${step}`} photos={questionPhotos(q.images)} />
            {q.context?.trim() && (
              <details key={`ctx-${step}`} className="qcontext"><summary>Details</summary><QuestionText text={q.context} /></details>
            )}
          </div>
          <div className="qopts" role={q.multiSelect ? "group" : "radiogroup"} aria-labelledby={`${ids}-question`}>
            {q.options.map((o, i) => {
              const on = a.picked.includes(o.label);
              const option = (
                <button key={o.label} type="button" disabled={disabled}
                  className={`qopt ${on ? "on" : ""} ${q.multiSelect ? "multi" : ""}`}
                  role={q.multiSelect ? "checkbox" : "radio"} aria-checked={on} onClick={() => pick(o.label)}>
                  <span className="qmark" aria-hidden>{q.multiSelect && on && <CheckIcon size={12} strokeWidth={2.2} />}</span>
                  <span className="qtext">
                    <span className="qlabel">
                      {o.label}
                      {o.recommended && <span className="qrec">Recommended</span>}
                    </span>
                    {o.description && <QuestionText as="span" className="qdesc" links={false} text={o.description} />}
                  </span>
                  <kbd className="qkey">{i + 1}</kbd>
                </button>
              );
              // A sibling, not inside the option: previewing must not pick it. Progress is saved, so leaving for the Outputs tab keeps it.
              if (o.mockup && loadMockup) {
                return (
                  <div key={o.label} className="qopt-row">
                    {option}
                    <button type="button" className="qpreview" aria-haspopup="dialog"
                      aria-label={`Preview the mockup for ${plainMarkdown(o.label)}`} onClick={() => openMock(o.label)}>
                      Preview
                    </button>
                  </div>
                );
              }
              return o.mockup && onPreview ? (
                <div key={o.label} className="qopt-row">
                  {option}
                  <button type="button" className="qpreview" title={`Preview ${o.mockup} in the Outputs tab`} onClick={() => onPreview(o.mockup!, step)}>
                    Preview
                  </button>
                </div>
              ) : option;
            })}
            {/* An option only filled in beforehand gives way to typed words (typeAnswer): no note beside it. */}
            <AnswerBox key={step} value={a.other} disabled={disabled} className={a.otherOn ? "on" : ""} inputRef={otherRef}
              placeholder={a.picked.length && (q.multiSelect || a.tapped) ? "Add a note to your pick" : "Or type your own"} label="Your own answer" onChange={(v) => typeOther(v)} onEnter={next} pictures={picturesOf(step)} />
          </div>
        </div>
      ) : steps ? (
        <div className="qbody">
          <div className="qquestion">Check your answers</div>
          <ul className="qcheck">
            {questions.map((qq, i) => (
              <li key={i}>
                <span className="qcheck-q">{plainMarkdown(qq.question)}</span>
                <GivenAnswer className="qcheck-a" answer={answers[i]} {...pics.of(i)} />
                <button type="button" className="link-btn qcheck-change" onClick={() => setStep(i, true)}
                  aria-label={`Change your answer to: ${plainMarkdown(qq.question)}`}>Change</button>
              </li>
            ))}
          </ul>
          <AnswerBox value={note} onChange={setNote} onEnter={send} disabled={disabled} pictures={picturesOf(-1)}
            placeholder={`Anything else ${who} should know? (optional)`} label={`Anything else ${who} should know (optional)`} />
        </div>
      ) : (
        <div className="qbody">
          <ol className="qsummary">
            {questions.map((qq, i) => (
              <li key={i}>
                <button className="link-btn" onClick={() => setStep(i, true)}>{plainMarkdown(qq.question)}</button>
                <GivenAnswer className="qsummary-a" answer={answers[i]} {...pics.of(i)} />
              </li>
            ))}
          </ol>
          <AnswerBox value={note} onChange={setNote} onEnter={send} disabled={disabled} pictures={picturesOf(-1)}
            placeholder={`Anything else ${who} should know? (optional)`} label={`Anything else ${who} should know (optional)`} />
        </div>
      )}

      <div className="qfoot">
        {total > 1 && <button className="btn ghost small qback" disabled={step === 0} onClick={() => setStep(backStep(step))}>Back</button>}
        {onClose && (
          <button className="btn ghost small qclose" disabled={disabled} onClick={() => once(onClose)}
            title={`Skip without answering: ${who} stops waiting on you, and is told you skipped it the next time it works`}>{total > 1 ? "Skip all" : "Skip"}</button>
        )}
        <span className="muted small qhint">{keyHint(total, q.multiSelect, a.other, summary, pictures)}</span>
        {summary || total === 1 ? (
          <button className="btn primary small qmain" disabled={disabled || pics.uploading} onClick={unlessJumped(send)}>{sending ? "Sending…" : pics.uploading ? "Uploading picture…" : total === 1 ? "Send answer" : "Send answers"}</button>
        ) : steps ? (
          <button className="btn primary small qmain" disabled={disabled} onClick={unlessJumped(next)}>{nextLabel(a, uploadsHere)}</button>
        ) : (
          <button className="btn primary small qmain" disabled={disabled} onClick={unlessJumped(next)}>{fromReview || step === total - 1 ? "Review →" : "Next →"}</button>
        )}
      </div>

      {mockAt !== null && loadMockup && mocks[mockAt] && !summary && (
        <MockupViewer options={mocks} start={mockAt} marks={marksIn(a)}
          onMark={(mark, shown) => update(step, (x) => markAnswer(x, saveMark(x, mark), q.multiSelect, shown))}
          onUnmark={(id, shown) => update(step, (x) => markAnswer(x, dropMark(x, id), q.multiSelect, shown))}
          loadMockup={loadMockup} disabled={disabled} onClose={() => setMockAt(null)}
          button={(label) => pickButton(sendsOnPick(total, q.multiSelect, a.other, pictures), a.picked.includes(label))}
          remark={(shown) => <AnswerBox value={a.other} disabled={disabled} className={a.otherOn ? "on" : ""}
            placeholder="What should change?" label="What should change?" onChange={(v) => typeOther(v, shown)} onEnter={() => setMockAt(null)} pictures={picturesOf(step, shown)} />}
          onUse={(label) => {
            setMockAt(null);
            // "Picked" beside words or a picture is a yes to both: another pick would take the option off again (pickAnswer).
            if (!q.multiSelect && (hasOwn(a) || uploadsHere) && a.picked.includes(label)) return;
            pick(label);
          }} />
      )}
    </div>
  );
}

/** One answer in the check before sending: its words, its pictures as tiles, and what is still uploading or went wrong. */
function GivenAnswer({ answer, uploads, error, className }: { answer: Answer; uploads: string[]; error: string | null; className: string }) {
  const n = uploads.length;
  const text = answerText(answer);
  return (
    <div className={className}>
      {text && !(n && text === "skipped") && <div>{text}</div>}
      <QuestionPhotos photos={answer.photos ?? []} label="Your pictures" />
      {n > 0 && <div className="muted" role="status">{n > 1 ? `${n} pictures are uploading…` : "1 picture is uploading…"}</div>}
      <FormError>{error}</FormError>
    </div>
  );
}

/** What was answered, as a sent message or saved progress has it: its words, and its pictures as tiles. */
function Said({ text, photos, className, lead, label }: { text: string; photos: string[]; className: string; lead?: string; label: string }) {
  return (
    <div className={className}>
      {(text || lead) && <div>{lead && <span className="muted">{lead}</span>}{text}</div>}
      <QuestionPhotos photos={photos} label={label} />
    </div>
  );
}

/**
 * A form its AI took back: one line with why, which opens to the questions as they stood, so an answer can still be typed.
 * unsent: what the user had picked or typed in it and not sent. It is shown then, and the card starts open.
 */
function SettledCard({ questions, why, unsent }: { questions: Question[]; why: string; unsent?: Progress }) {
  const given = (a?: Answer) => !!a && (a.picked.length > 0 || hasOwn(a));
  const noted = !!unsent && (!!unsent.note.trim() || !!unsent.photos?.length);
  return (
    <details className="qcard answered closed settled" open={(!!unsent && (unsent.answers.some(given) || noted)) || undefined}>
      <summary className="qcard-head"><span className="qcard-title">No longer needed: {why}</span></summary>
      <ol className="qanswered">
        {questions.map((q, i) => (
          <li key={i}>
            <div className="qa-q"><QuestionText as="span" text={q.question} /></div>
            <QuestionPhotos photos={questionPhotos(q.images)} />
            <ul className="qa-opts">{q.options.map((o) => <li key={o.label}>{plainMarkdown(o.label)}</li>)}</ul>
            {given(unsent?.answers[i]) && <Said className="qa-unsent" text={`Your answer, not sent: ${answerText(unsent!.answers[i])}`.trimEnd()} photos={unsent!.answers[i].photos ?? []} label="Your pictures, not sent" />}
            {q.context?.trim() && (
              <details className="qcontext"><summary>Details</summary><QuestionText text={q.context} /></details>
            )}
          </li>
        ))}
      </ol>
      {noted && <Said className="qa-note" lead="Your note, not sent: " text={unsent!.note.trim()} photos={unsent!.photos ?? []} label="Your pictures, not sent" />}
    </details>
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
            {answers[i] && <Said className="qa-a" {...splitPhotos(answers[i]!)} label="Pictures in the answer" />}
            {q.context?.trim() && (
              <details className="qcontext"><summary>Details</summary><QuestionText text={q.context} /></details>
            )}
          </li>
        ))}
      </ol>
      {note && <Said className="qa-note" lead="Also: " {...splitPhotos(note)} label="Pictures in the note" />}
    </div>
  );
}
