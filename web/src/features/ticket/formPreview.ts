/**
 * A mockup previewed from a questions form (an option's Preview link): which question it belongs to, flipping
 * through that question's mockups, and picking the shown one into the form's saved progress (the same store the
 * form loads from when the chat shows again). No React or DOM, so it can be unit tested.
 */
import { forget, loadSaved, save, type Store } from "../../lib/drafts";
import { type Answer, fresh, hasOwn, type Progress, startProgress } from "./questionForms";
import { findOutput } from "../files/outputFind";
import { dropMark, type FormMark } from "../files/mockParts";

// Only the fields used here (structurally the same as api.ts's), so the root typecheck and bun tests can load this file.
interface Question {
  question: string;
  multiSelect?: boolean;
  options: { label: string; description?: string; recommended?: boolean; mockup?: string }[];
}

/** Where a preview came from: the form's saved-progress key, its questions, and the question the Preview was on. */
export interface FormPreview {
  key: string;
  questions: Question[];
  step: number;
}

/** Path of an option's mockup in the outputs folder. */
export const mockupPath = (mockup: string) => `mockups/${mockup}`;

/** A question's options that have a mockup (others are skipped), in order: what a preview's arrows go through. */
export const mockupOptions = (q: Pick<Question, "options">): { label: string; mockup: string }[] =>
  q.options.flatMap((o) => (o.mockup ? [{ label: o.label, mockup: o.mockup }] : []));

/**
 * The form preview's pick button. When a pick sends the form at once it always says so, also on the picked option
 * (a new form starts with one picked): a tap there sends.
 */
export function pickButton(sends: boolean, picked: boolean): { label: string; picked: boolean } {
  if (sends) return { label: "Send this answer", picked: false };
  return { label: "Use this design", picked };
}

/**
 * The question's options that have a mockup (others are skipped), in order, with their file path. Given the outputs
 * folder's files, each path is the file actually there (findOutput: mockups/ or the outputs root), and a missing
 * mockup is skipped.
 */
export function previewOptions(from: FormPreview, files?: ReadonlySet<string>): { label: string; file: string }[] {
  const q = from.questions[from.step];
  if (!q) return [];
  return mockupOptions(q).flatMap((o) => {
    const file = files ? findOutput(files, mockupPath(o.mockup)) : mockupPath(o.mockup);
    return file ? [{ label: o.label, file }] : [];
  });
}

/** The file `by` steps from `file` among `list`, wrapping round; `file` itself when it isn't in the list. */
export function flipTo(list: { file: string }[], file: string, by: number): string {
  const at = list.findIndex((o) => o.file === file);
  if (at < 0 || !list.length) return file;
  return list[(at + by + list.length * Math.abs(by)) % list.length].file;
}

/** "None of these", "Nothing", "Neither, thanks": an answer no other pick goes with. English only. */
const NONE = /^(?:none|nothing|neither)(?=[\s,.]|$)/i;
const isNone = (label: string) => NONE.test(label.trim());

/**
 * One option picked as the form's own option buttons do it: many-answer questions toggle it, one-answer questions take
 * only it, and where many can be picked "None ..." and a real answer take each other off. Typed words and pictures stay beside it, and while there are any a second tap takes the option off again.
 */
export function pickAnswer(a: Answer, label: string, multiSelect?: boolean): Answer {
  if (multiSelect) {
    if (a.picked.includes(label)) return { ...a, picked: a.picked.filter((l) => l !== label) };
    return { ...a, picked: isNone(label) ? [label] : [...a.picked.filter((l) => !isNone(l)), label] };
  }
  const words = !!a.other.trim();
  const { tapped: _, ...rest } = a;
  if (hasOwn(a) && a.picked.includes(label)) return { ...rest, picked: [], otherOn: words };
  return { ...rest, picked: [label], otherOn: words, tapped: true };
}

/** Typing in "Or type your own": the words count while there are any. On a one-answer question an option the user picked stays beside them; one only filled in beforehand gives way. */
export function typeAnswer(a: Answer, other: string, multiSelect?: boolean): Answer {
  const words = !!other.trim();
  return { ...a, other, otherOn: words, picked: multiSelect || !words || a.tapped ? a.picked : [] };
}

/**
 * The answer with its pictures changed. They work like typed words: an option only filled in beforehand gives way to
 * the first one, one the user picked stays. `shown`: the design on screen when it was added in the mockup window
 * (as in markAnswer and wordsOn).
 */
export function photosAnswer(a: Answer, photos: string[], multiSelect?: boolean, shown?: string): Answer {
  const { photos: _, about, ...rest } = a;
  const noted = !multiSelect && shown !== undefined && photos.length > 0 && a.picked.includes(shown);
  const next: Answer = {
    ...rest, picked: multiSelect || !photos.length || a.tapped || noted ? a.picked : [],
    ...(noted ? { tapped: true } : {}), ...(photos.length ? { photos } : {}),
  };
  return wordsOn(about && ownWords(next) ? { ...next, about } : next, shown);
}

/** The form's progress with one more picture, on question `at` (-1: the note at the end). */
export function withPhoto(p: Progress, questions: Pick<Question, "multiSelect">[], at: number, src: string, shown?: string): Progress {
  if (at < 0) return { ...p, photos: [...(p.photos ?? []), src] };
  return { ...p, answers: p.answers.map((a, i) => (i === at ? photosAnswer(a, [...(a.photos ?? []), src], questions[at].multiSelect, shown) : a)) };
}

/** The form's progress without one of its pictures. */
export function withoutPhoto(p: Progress, questions: Pick<Question, "multiSelect">[], at: number, src: string): Progress {
  const rest = (photos: string[] = []) => { const i = photos.indexOf(src); return photos.filter((_, j) => j !== i); };
  if (at >= 0) return { ...p, answers: p.answers.map((a, i) => (i === at ? photosAnswer(a, rest(a.photos), questions[at].multiSelect) : a)) };
  const { photos, ...none } = p;
  const left = rest(photos);
  return left.length ? { ...none, photos: left } : none;
}

/**
 * The answer with its mockup comments changed (files/mockParts.ts): their lines are typed words like any other.
 * `shown`: the design on screen when they were written in its window. When it is the picked one, the words are a note
 * to it, so an option only filled in beforehand counts as the user's own pick from then on. The form's own box passes none.
 */
export function markAnswer(a: Answer, boxed: { other: string; marks: FormMark[] }, multiSelect?: boolean, shown?: string): Answer {
  const noted = !multiSelect && shown !== undefined && !!boxed.other.trim() && a.picked.includes(shown);
  const { marks: _, about, ...rest } = typeAnswer(noted ? { ...a, tapped: true } : a, boxed.other, multiSelect);
  return { ...rest, ...(boxed.marks.length ? { marks: boxed.marks } : {}), ...(about && ownWords({ ...boxed, photos: a.photos }) ? { about } : {}) };
}

/** Whether the box holds a picture, or more words than its numbered comments, whose lines name their file already. */
const ownWords = (boxed: { other: string; marks?: FormMark[]; photos?: string[] }): boolean =>
  !!boxed.photos?.length || !!(boxed.marks ?? []).reduce((b, m) => dropMark(b, m.id), boxed).other.trim();

/** The answer after words typed in the mockup window: it remembers the design on screen (`shown`), which answerText names. The form's own box passes none. */
export const wordsOn = (a: Answer, shown?: string): Answer =>
  shown === undefined || a.about?.includes(shown) || !ownWords(a) ? a : { ...a, about: [...(a.about ?? []), shown] };

/** The form's progress as it would show now: saved, or where a new form starts. */
export function loadProgress(store: Store | null, from: FormPreview): Progress {
  return startProgress(from.questions, loadSaved<Progress>(store, from.key));
}

/** Whether `label` is picked on the preview's question. */
export function isPicked(store: Store | null, from: FormPreview, label: string): boolean {
  return !!loadProgress(store, from).answers[from.step]?.picked.includes(label);
}

/**
 * Picks `label` on the preview's question and saves it where the form reads it, on that question. Kept or removed
 * the way the form's own saving does (progress equal to a new form's is not kept).
 */
export function pickFromPreview(store: Store | null, from: FormPreview, label: string): Progress {
  const p = loadProgress(store, from);
  const q = from.questions[from.step];
  if (!q || !p.answers[from.step]) return p;
  const next: Progress = { ...p, step: from.step, answers: p.answers.map((a, i) => (i === from.step ? pickAnswer(a, label, q.multiSelect) : a)) };
  if (JSON.stringify(next) === JSON.stringify(fresh(from.questions))) forget(store, from.key);
  else save(store, from.key, next);
  return next;
}

/** The ticket panel's Outputs state: the tab, the file asked for, and the form it was previewed from (null: not from a form). */
export interface OutputOpen { tab: string; file: string | null; form: FormPreview | null }

/** A file link in the chat (a form option's Preview passes its form): Outputs opens on that file. */
export const openOutput = (name: string, form: FormPreview | null = null): OutputOpen => ({ tab: "outputs", file: name, form });

/**
 * Closing the reader (Back, its back button, Esc): one opened from a form goes back to the Chat tab, where the chat
 * lands on that open form with its picks; otherwise it stays in Outputs, back on the list.
 */
export const closeOutput = (s: OutputOpen): OutputOpen => (s.form ? { tab: "chat", file: null, form: null } : { ...s, file: null });
