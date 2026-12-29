/** The question form's steps (the phone's one-question-at-a-time look, the move after a pick, the key hint) and the chat's "Answer N questions" chip: step rules only (no React, so they can be unit tested). */
import { type Answer, hasOwn } from "./questionForms";

/** Wait after a pick-one tap before moving on, so the user sees their pick land. */
export const AUTO_NEXT_MS = 250;

/** After the form moved on by itself: how long its main button ignores a tap, which was meant for the step before. */
export const AUTO_GUARD_MS = 700;

/** Whether a form shows one question per step with a progress bar (phone, two or more questions). */
export const stepped = (phone: boolean, total: number) => phone && total > 1;

/** Nothing picked, typed or shown: the step's main button says Skip, not Next. */
export const isEmpty = (a: Answer) => !a.picked.length && !(a.otherOn && a.other.trim()) && !a.photos?.length;

/** The main button's label on a question step. uploading: a picture for it is on its way. */
export const nextLabel = (a: Answer, uploading = false) => (isEmpty(a) && !uploading ? "Skip" : "Next");

/**
 * The step to move to on its own after a pick (tap, click or number key; phone and computer), or null to stay. Only a pick-one question moves on, and
 * only when the tap picked the option (not on a multi-select, where the user may pick more) and no own words stand
 * or pictures stand beside it (the user may still be writing). The last question moves to the
 * "Check your answers" step, Review on a computer (step === total); nothing is sent by itself. toReview: the question
 * was opened from there (Change), so the pick goes straight back.
 */
export function autoNext(step: number, total: number, multi: boolean | undefined, after: Answer, label: string, toReview = false): number | null {
  if (multi || step >= total || !after.picked.includes(label) || hasOwn(after)) return null;
  return nextStep(step, total, toReview);
}

/** Next or Skip: on to the next question, then to "Check your answers"; straight there when the question was opened from it. */
export const nextStep = (step: number, total: number, toReview = false) => (toReview ? total : Math.min(step + 1, total));

/** Back: the question before (none before the first). */
export const backStep = (step: number) => Math.max(step - 1, 0);

/** The progress bar: one segment per question, "done" before the current step (all of them on Check your answers). */
export function segments(step: number, total: number): ("done" | "cur" | "todo")[] {
  return Array.from({ length: total }, (_, i) => (i < step ? "done" : i === step ? "cur" : "todo"));
}

/** The words beside the bar: "2 of 3", or "Check" on the last step. */
export const progressText = (step: number, total: number) => (step >= total ? "Check" : `${step + 1} of ${total}`);

/**
 * The chip over the message box: its label while an open form waits out of view, else null (hidden). barForForm: the
 * phone's "Your turn" bar shows for that form, and its button already leads there, so the chip stays hidden (one control).
 */
export function waitingChip(questions: number | null, formOnScreen: boolean, barForForm = false): string | null {
  if (!questions || formOnScreen || barForForm) return null;
  return `Answer ${questions} question${questions > 1 ? "s" : ""}`;
}

/** A form of one pick-one question with nothing of the user's own beside the options (typed words, a picture, or one that is uploading: `pictures`): picking an option sends it at once. */
export const sendsOnPick = (total: number, multiSelect: boolean | undefined, other: string, pictures = false) => total === 1 && !multiSelect && !other.trim() && !pictures;

/** The keys named between the footer's buttons. Enter sends from the last page and from a one-question form, which has no other page. */
export function keyHint(total: number, multiSelect: boolean | undefined, other: string, summary: boolean, pictures = false): string {
  if (summary) return "Enter to send";
  if (sendsOnPick(total, multiSelect, other, pictures)) return "1-9 to pick and send";
  if (total > 1 && !multiSelect && !other.trim() && !pictures) return "1-9 to pick and go on";
  return `1-9 to pick · ${total === 1 ? "Enter to send" : "Enter for next"}`;
}
