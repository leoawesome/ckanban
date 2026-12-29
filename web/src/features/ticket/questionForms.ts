/** Questions forms in a chat: which are open, answered or asked again, and the progress that carries between them (no React, so it can be unit tested). */
import { photoMarkdown } from "../../lib/attachText";
import type { FormMark } from "../files/mockParts";

// Only the fields used here (structurally the same as api.ts's), so server tests can import this file.
interface Question {
  question: string;
  context?: string;
  multiSelect?: boolean;
  options: { label: string; description?: string; recommended?: boolean }[];
}
interface SessionEntry {
  uuid: string;
  role: "user" | "assistant";
  kind: string;
  huddleId?: string;
  peer?: { dir?: string; ticketId?: string | null; title?: string; automation?: string };
  questions?: Question[];
  /** The message's words: a typed reply (not a form's "My answers:" message) closes a form as "replied". */
  text?: string;
  /** Sent while the run still worked: it never closes a form that run asked, unless it is the form's answers. */
  steer?: boolean;
  /** Another ticket's message, or one passed on from the Chat page, that leaves the open form open. */
  keepsForm?: boolean;
}

export interface Answer {
  picked: string[];
  otherOn: boolean;
  other: string;
  /** Pick-one: the user picked the option (it wasn't only filled in beforehand), so it stays when they type. Missing in older saved progress. */
  tapped?: boolean;
  /** Comments on this question's mockups. Each also stands as a line in `other`, which is what gets sent (files/mockParts.ts). */
  marks?: FormMark[];
  /** The designs (option labels) on screen while the user typed in the mockup window (formPreview.ts `wordsOn`): answerText names them in front of the words when one isn't picked. */
  about?: string[];
  /** Pictures that belong to this answer (`/api/attachments/...`), in order. They count like typed words; missing when there are none. */
  photos?: string[];
}

/** Whether the user added something of his own to the answer: words or a picture. */
export const hasOwn = (a: Answer) => !!a.other.trim() || !!a.photos?.length;

/** Progress saved while answering; `sig` ties it to these exact questions. */
export interface Progress {
  sig: string;
  answers: Answer[];
  step: number;
  note: string;
  /** Pictures added to the note. */
  photos?: string[];
}

export const questionSig = (q: Question) => [q.question, q.options.map((o) => o.label)] as const;
export const signature = (questions: Question[]) => JSON.stringify(questions.map(questionSig));

export function initial(q: Question): Answer {
  const rec = q.options.find((o) => o.recommended) ?? (q.multiSelect ? undefined : q.options[0]);
  return { picked: rec ? [rec.label] : [], otherOn: false, other: "" };
}

export function fresh(questions: Question[]): Progress {
  return { sig: signature(questions), answers: questions.map(initial), step: 0, note: "" };
}

/** Progress from before a pick and words went together: words set aside by a pick stood in the box but weren't sent. They count again, beside that pick. */
const withWords = (a: Answer): Answer => (a.other.trim() && !a.otherOn ? { ...a, otherOn: true, ...(a.picked.length ? { tapped: true } : {}) } : a);

const validAnswer = (a: unknown): a is Answer =>
  !!a && typeof a === "object" && Array.isArray((a as Answer).picked) && typeof (a as Answer).other === "string";

/**
 * Where a form starts: its saved progress when it is for these exact questions; otherwise, progress saved for an
 * earlier form it replaced (asked again after a board update) carries over question by question (same question and
 * options), with the note; anything else starts fresh. The saved object itself comes back when it can be used as it is.
 */
export function startProgress(questions: Question[], saved: Progress | null | undefined): Progress {
  const sig = signature(questions);
  if (saved && saved.sig === sig && Array.isArray(saved.answers) && saved.answers.length === questions.length && saved.answers.every(validAnswer)) {
    const answers = saved.answers.map(withWords);
    return answers.every((a, i) => a === saved.answers[i]) ? saved : { ...saved, answers };
  }
  const base = fresh(questions);
  if (!saved || typeof saved.sig !== "string" || !Array.isArray(saved.answers)) return base;
  let old: string[] = [];
  try {
    const parsed = JSON.parse(saved.sig);
    if (Array.isArray(parsed)) old = parsed.map((x) => JSON.stringify(x));
  } catch {}
  const answers = questions.map((q, i) => {
    const j = old.indexOf(JSON.stringify(questionSig(q)));
    const a = j >= 0 ? saved.answers[j] : undefined;
    return validAnswer(a) ? withWords(a) : base.answers[i];
  });
  return { ...base, answers, note: typeof saved.note === "string" ? saved.note : "", ...(saved.photos?.length ? { photos: saved.photos } : {}) };
}

/** An answer the user gave himself; one only filled in beforehand isn't (pick any: the picks differ from how it came). */
function ownPick(q: Question, a: Answer): boolean {
  if (!q.multiSelect) return !!a.tapped && a.picked.length > 0;
  const { picked } = initial(q);
  return a.picked.length !== picked.length || a.picked.some((l) => !picked.includes(l));
}

/**
 * Where a form starts that asks again after the user typed a message instead of answering `before`: his own picks and
 * words (and the note) for every question with the same text and options, the new recommendation for all the rest.
 */
export function carriedProgress(questions: Question[], before: Question[], saved: Progress | null | undefined): Progress {
  const base = fresh(questions);
  if (!saved) return base;
  const old = startProgress(before, saved);
  const same = (q: Question) => JSON.stringify([questionSig(q), !!q.multiSelect]);
  const olds = before.map(same);
  const answers = questions.map((q, i) => {
    const j = olds.indexOf(same(q));
    if (j < 0) return base.answers[i];
    const a = old.answers[j];
    if (ownPick(before[j], a)) return a;
    if (!hasOwn(a)) return base.answers[i];
    // Only words or pictures: beside the picks of a "pick any" the new recommendation stands, on a pick-one they are the answer.
    return { picked: q.multiSelect ? base.answers[i].picked : [], otherOn: !!a.other.trim(), other: a.other, ...(a.photos ? { photos: a.photos } : {}), ...(a.marks ? { marks: a.marks } : {}), ...(a.about ? { about: a.about } : {}) };
  });
  return { ...base, answers, note: old.note, ...(old.photos ? { photos: old.photos } : {}) };
}

export type FormState =
  /**
   * Waiting for the user's answers. from: the form he typed a message at instead of answering, when this is the next one
   * after it: at is its entry index, key where its progress is kept (carriedProgress).
   */
  | { state: "open"; key: string; from?: { key: string; at: number } }
  /** by: the index of the user's message that answered it, when it is in the chat (not while the answer is on its way). */
  | { state: "answered"; by?: number }
  /** The user closed it without answering (Skip), or it closed by itself when they answered in its task's chat. */
  | { state: "closed" }
  /** Asked again further down (a board update came in before the user answered): same says whether the questions match. */
  | { state: "replaced"; same: boolean }
  /** The user typed a chat message instead of answering (by: its index): the form closed without answers. */
  | { state: "replied"; by?: number };

/** How a form's answers message starts (answersMessage). */
const ANSWERS_HEAD = /^\s*My answers:\n/;

/** Whether a message is a form's answers (answersMessage), not something the user typed. */
export const isAnswersMessage = (text: string) => ANSWERS_HEAD.test(text);

/** A user message that answers forms above it; board updates (kind "board"), huddle messages and an automation's items don't. */
const answers = (e: SessionEntry) => e.role === "user" && e.kind === "text" && !e.huddleId && !e.peer?.automation;

/**
 * Whether a message closes the form above it; the server decides the same (`closes_form` in the Claude chat parser),
 * so the form the page shows open is the one Claude is told about. A message sent while the run still worked
 * (steer) closes it only when it is the form's answers: a note mid-reply isn't an answer. Another ticket's message
 * doesn't when the server marked it (keepsForm); one without the mark is from an old chat or its own main ticket.
 * older: the form is from before the run that works now (a marked message started it), so words the user types mid-run
 * close it as they would at rest; another AI's words mid-run still don't.
 */
const closesForm = (e: SessionEntry, older: boolean) => answers(e) && !e.keepsForm
  && (!e.steer || (typeof e.text === "string" && (ANSWERS_HEAD.test(e.text) || (older && !e.peer && !e.text.trimStart().startsWith("Message from ")))));

/**
 * The state of every questions form in the chat, by entry index. A form followed by another one before the user
 * answered is replaced by it; a chain of such forms shares one saved-progress key (the first form's uuid), so what the
 * user typed into the old form shows up in the new one. replying: the user's answer is on its way ("typed": a message
 * they typed, not the form's answers). After a typed message the next form keeps its own key and says where the old
 * form's progress is (from).
 * closed: the uuids of forms the user closed (Ticket.closedForms); closeLatest: the newest open form counts as closed
 * too (askClosed: closed after the last run ended, also when the board only knows that it closed, not which form).
 */
export function formStates(entries: SessionEntry[], replying: boolean | "typed" = false, closed: ReadonlySet<string> = new Set(), closeLatest = false): Map<number, FormState> {
  const out = new Map<number, FormState>();
  let chain = null as { key: string; last: number; from?: { key: string; at: number } } | null;
  let typedOver: { key: string; at: number } | undefined;
  let older = false;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (closesForm(e, older)) {
      older = false;
      // A typed message isn't the form's answers: say so instead of "Answered" (an entry without its words, from an
      // older caller, still reads as answered).
      const typed = typeof e.text === "string" && !ANSWERS_HEAD.test(e.text);
      if (chain) {
        out.set(chain.last, typed ? { state: "replied", by: i } : { state: "answered", by: i });
        typedOver = typed ? { key: chain.key, at: chain.last } : undefined;
      }
      chain = null;
      continue;
    }
    if (e.keepsForm && !e.steer) older = true;
    if (!e.questions) continue;
    older = false;
    if (chain) out.set(chain.last, { state: "replaced", same: signature(entries[chain.last].questions!) === signature(e.questions) });
    const key: string = chain?.key ?? e.uuid;
    const from = chain ? chain.from : typedOver;
    typedOver = undefined;
    chain = { key, last: i, from };
    out.set(i, { state: "open", key, ...(from ? { from } : {}) });
    // A closed form ends its chain: a later form starts fresh, and nothing answers the closed one.
    if (closed.has(e.uuid)) {
      out.set(i, { state: "closed" });
      chain = null;
    }
  }
  if (chain && replying) out.set(chain.last, replying === "typed" ? { state: "replied" } : { state: "answered" });
  else if (chain && closeLatest) out.set(chain.last, { state: "closed" });
  return out;
}

/** A colleague's answers, passed on by the user or by themselves (then without the name) (rust/src/share/send.rs): who gave them, then their lines quoted. */
const FROM_COLLEAGUE = /^\(These answers are from (?:"[^"\n]*", )?a colleague [^\n]*\)\n\n(?=>)/;

/** A colleague's lines without the marks (what follows them is another message); the user's own answers as they are. */
function answerLines(text: string): string[] {
  const head = FROM_COLLEAGUE.exec(text);
  if (!head) return text.split("\n");
  const lines = text.slice(head[0].length).split("\n");
  const end = lines.findIndex((l) => !l.startsWith(">"));
  return (end < 0 ? lines : lines.slice(0, end)).map((l) => l.replace(/^> ?/, ""));
}

/**
 * The answers in the message a form sent (answersMessage), paired with its questions by their text: one per question
 * (null when the message doesn't answer it, e.g. the user typed their own message), plus the note after the list.
 */
export function parseAnswers(text: string, questions: Pick<Question, "question">[]): { answers: (string | null)[]; note: string } {
  const none = { answers: questions.map(() => null), note: "" };
  const m = ANSWERS_HEAD.exec(text);
  if (!m) return none;
  const items: string[] = [];
  const lines = answerLines(text.slice(m[0].length));
  let i = 0;
  for (; i < lines.length; i++) {
    const l = lines[i];
    if (l.startsWith("- ")) items.push(l.slice(2));
    else if (l.startsWith("  ") && items.length) items[items.length - 1] += `\n${l.slice(2)}`;
    else break;
  }
  const note = lines.slice(i).join("\n").trim();
  const used = new Set<number>();
  const answers = questions.map((q) => {
    const head = `${q.question} → `;
    const j = items.findIndex((it, k) => !used.has(k) && it.startsWith(head));
    if (j < 0) return null;
    used.add(j);
    // The pick alone: newer messages add " (not your pick: …)" for Claude when it differs from the recommended one.
    return items[j].slice(head.length).replace(NOT_YOUR_PICK, "").trim();
  });
  return { answers, note };
}

/** The note answersMessage adds after a single pick that differs from Claude's recommended option. */
const NOT_YOUR_PICK = / \(not your pick: [^\n]*\)$/;

/** The user's own answers as the chat shows them: without that note, which is there for the AI. Anything else stays as it is. */
export const shownAnswers = (text: string) =>
  (isAnswersMessage(text) ? text.replace(new RegExp(NOT_YOUR_PICK.source, "gm"), "") : text);

/** 'On "b: cards": ' before words written on a design that isn't picked, so they aren't taken for the picked one or for all. */
function aboutText({ about = [], picked }: Answer): string {
  if (about.every((l) => picked.includes(l))) return "";
  const names = about.map((l) => `"${l.replace(/\s*\n\s*/g, " ").trim()}"`);
  return `On ${[names.slice(0, -1).join(", "), names.at(-1)].filter(Boolean).join(" and ")}: `;
}

/**
 * One answer as the sent message shows it: the picked options, then the typed text (aboutText in front), joined with
 * "; ". Its pictures aren't in it (they show as tiles, and answerForClaude adds them): "" when they are all there is.
 */
export function answerText(a: Answer): string {
  const words = a.otherOn ? a.other.trim() : "";
  const own = words || a.photos?.length ? (aboutText(a) + words).trim() : "";
  const parts = [...a.picked, ...(own ? [own] : [])];
  if (!parts.length && a.photos?.length) return "";
  // Indent extra lines so a multi-line answer stays inside its list item.
  // Older messages said "(no preference)" here; parseAnswers shows either as written.
  return parts.length ? parts.join("; ").replace(/\n/g, "\n  ") : "skipped";
}

const photoLines = (photos: string[] = []) => photos.map(photoMarkdown);

/**
 * What Claude reads for one answer: answerText, its pictures (each on a line of the same list item), plus " (not your pick: <recommended>)" when the user picked one
 * option of a pick-one question and it isn't the one Claude recommended (so Claude knows the user chose against it).
 */
function answerForClaude(q: Pick<Question, "question"> & Partial<Pick<Question, "options" | "multiSelect">>, a: Answer): string {
  const text = [answerText(a), ...photoLines(a.photos)].filter(Boolean).join("\n  ");
  const rec = q.multiSelect ? undefined : q.options?.find((o) => o.recommended);
  if (!rec || a.picked.length !== 1 || a.picked[0] === rec.label) return text;
  return `${text} (not your pick: ${rec.label.replace(/\s*\n\s*/g, " ").trim()})`;
}

/** The one chat message a form sends (the board's form uses this). */
export function answersMessage(
  questions: (Pick<Question, "question"> & Partial<Pick<Question, "options" | "multiSelect">>)[],
  answers: Answer[],
  note = "",
  notePhotos: string[] = [],
): string {
  const lines = questions.map((q, i) => `- ${q.question} → ${answerForClaude(q, answers[i] ?? { picked: [], otherOn: false, other: "" })}`);
  const last = [note.trim(), ...photoLines(notePhotos)].filter(Boolean).join("\n");
  return `My answers:\n${lines.join("\n")}${last ? `\n\n${last}` : ""}`;
}

/** Words only: lower case, no marks, punctuation or extra spaces (so "**Pick one?**" matches "pick one"). */
const words = (s: string) => s.toLowerCase().replace(/\]\([^)\s]*\)/g, " ").replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/**
 * Whether a reply only repeats a questions form it follows (its questions, context or options): the chat then
 * shows the form alone, not the same report twice. Each line (or sentence) of the reply counts as repeated when the
 * form says it too; the reply repeats the form when it repeats a question or context and at least 80% of its text is
 * in such lines.
 */
export function repeatsForm(text: string, questions: Question[]): boolean {
  const form = ` ${words(questions.flatMap((q) => [q.question, q.context ?? "", ...q.options.flatMap((o) => [o.label, o.description ?? ""])]).join("\n"))} `;
  const parts = text.split(/\n+|(?<=[.!?:])\s+/).map(words).filter(Boolean);
  const total = parts.reduce((n, p) => n + p.length, 0);
  if (!total) return false;
  const repeated = parts.filter((p) => form.includes(` ${p} `));
  // It must repeat a question or its context, not only an option label like "Yes".
  const asked = ` ${words(questions.flatMap((q) => [q.question, q.context ?? ""]).join("\n"))} `;
  if (!repeated.some((p) => p.includes(" ") && asked.includes(` ${p} `))) return false;
  return repeated.reduce((n, p) => n + p.length, 0) / total >= 0.8;
}
