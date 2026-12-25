/**
 * Numbered comments on an HTML mockup or file (no React or DOM, so it can be unit tested): what a comment is, what the
 * page in the sealed frame may say, the message that hands the comments over, and their lines in a question form's box.
 */
import { MOCKUP_PREFIX } from "../../lib/drafts";

/** A part of the page the user pointed at. */
export interface MockPart {
  /** What it is in plain words ("button"), one of KINDS. */
  kind: string;
  /** The words shown in it, cut at MAX_WORDS. */
  words: string;
  /** The words around it when other parts say the same (the second "Edit" of a list), else "". */
  near: string;
  selector: string;
  /** Tag, text and the text around it, to find it again when the page changed (mockFrame.ts). */
  key: string;
}
export interface MockComment extends MockPart {
  id: string;
  /** What the user wrote. */
  note: string;
}
/** A comment written in a question form's mockup pop-up; it stands as a line in that question's answer box. */
export interface FormMark extends MockComment {
  /** The mockup's file name in outputs/mockups. */
  file: string;
  n: number;
}
/** Where the part stands, in the frame's own pixels. */
export interface PartRect { x: number; y: number; w: number; h: number }

export const MAX_WORDS = 120;
export const MAX_SELECTOR = 300;
export const MAX_KEY = 200;
export const MAX_NOTE = 2000;
export const MAX_COMMENTS = 50;

/** Tag or role to plain words. A tag that isn't here is a "box", or "text" when it only holds words. */
export const KINDS: Record<string, string> = {
  button: "button", a: "link", link: "link", tab: "tab", switch: "switch", checkbox: "checkbox", radio: "option", range: "slider",
  h1: "heading", h2: "heading", h3: "heading", h4: "heading", h5: "heading", h6: "heading", heading: "heading",
  p: "text", span: "text", b: "text", strong: "text", em: "text", i: "text", small: "text", text: "text",
  img: "picture", picture: "picture", svg: "drawing", canvas: "drawing", video: "video",
  input: "field", textarea: "field", textbox: "field", select: "list to pick from", combobox: "list to pick from", label: "label",
  ul: "list", ol: "list", li: "list item", listitem: "list item", table: "table", tr: "table row", row: "table row", td: "table cell", th: "table cell",
  nav: "menu", header: "header", footer: "footer", form: "form", dialog: "dialog", body: "whole page", box: "box",
};
const KIND_WORDS = new Set(Object.values(KINDS));

/** Marks every message between the board and the page in the frame. */
export const CK = "ck-comments";

/** What the board tells the page: which parts have a number, and what is being written about. Never the comments' words. */
export interface ToFrame {
  ck: typeof CK;
  type: "show" | "open";
  /** Picking is on. */
  on?: boolean;
  list?: { id: string; n: number; selector: string; key: string }[];
  /** The comment being edited, "new" for the part just picked. */
  at?: string | null;
  look?: { pin: string; onPin: string; pick: string };
  /** `open`: show this comment's part and say where it is. */
  id?: string;
}

/** What the page may say. */
export type FromFrame =
  | { type: "ready" }
  /** Escape was pressed in the page while picking. */
  | { type: "done" }
  | { type: "pick"; part: MockPart; rect: PartRect }
  | { type: "open"; id: string; rect: PartRect }
  /** Comments whose part isn't on the page, and parts found again in another place. */
  | { type: "parts"; missing: string[]; moved: { id: string; selector: string }[] };

const ID = /^m_[a-z0-9]{1,12}$/;
export const newMarkId = () => `m_${Math.random().toString(36).slice(2, 10) || "0"}`;

/** One line of plain text, cut to a length. */
const plain = (v: unknown, max: number): string | null =>
  typeof v === "string" ? v.slice(0, max * 4).replace(/[\s\p{Cc}]+/gu, " ").trim().slice(0, max).trimEnd() : null;
/** Letters nobody sees, which could carry words of their own (U+2800 is an empty Braille pattern). */
const UNSEEN = String.raw`\p{Cf}\p{Default_Ignorable_Code_Point}\u{2800}`;
const unseen = new RegExp(`[${UNSEEN}]`, "gu");
/** Words of a page as they are shown or go into a message. */
export const shown = (v: unknown, max: number): string | null =>
  plain(typeof v === "string" ? v.slice(0, max * 4).replace(unseen, "") : v, max);
/** A path as `pathOf` in mockFrame.ts writes it, so a page can't pass sentences off as one. */
const PATH = (() => {
  const name = String.raw`(?:[\w-]|[^\x00-\x7f\s${UNSEEN}]|\\[0-9a-f]{1,6} |\\[^0-9a-f\s])+`;
  const step = String.raw`(?:#${name}|${name}(?:\.${name}){0,2}(?::nth-of-type\(\d{1,5}\))?)`;
  return new RegExp(`^${step}(?: > ${step})*$`, "u");
})();
/** A selector that is too long would name something else when cut: it is left out. */
const selectorOf = (v: unknown): string | null => (typeof v !== "string" ? null : v.length <= MAX_SELECTOR && PATH.test(v) ? v : "");
export const rectOf = (v: unknown): PartRect | null => {
  const r = v as PartRect | null;
  return r && typeof r === "object" && [r.x, r.y, r.w, r.h].every((n) => typeof n === "number" && Number.isFinite(n)) ? { x: r.x, y: r.y, w: r.w, h: r.h } : null;
};

/** A part as the page or this browser's storage tells it: only a known kind, plain words cut to length, and a real path. */
function partOf(v: unknown): MockPart | null {
  const p = (v ?? {}) as Record<string, unknown>;
  const words = shown(p.words, MAX_WORDS), near = shown(p.near, MAX_WORDS), key = plain(p.key, MAX_KEY), selector = selectorOf(p.selector);
  if (words === null || near === null || key === null || selector === null || typeof p.kind !== "string" || !KIND_WORDS.has(p.kind)) return null;
  return { kind: p.kind, words, near, selector, key };
}

/** A message from the page in the frame, which is untrusted: only these shapes count, cut to length, as plain text. */
export function readFrame(data: unknown): FromFrame | null {
  const m = data as Record<string, unknown> | null;
  if (!m || typeof m !== "object" || m.ck !== CK) return null;
  if (m.type === "ready" || m.type === "done") return { type: m.type };
  if (m.type === "pick") {
    const part = partOf(m.part), rect = rectOf(m.rect);
    return part && rect ? { type: "pick", part, rect } : null;
  }
  if (m.type === "open") {
    const rect = rectOf(m.rect);
    return typeof m.id === "string" && ID.test(m.id) && rect ? { type: "open", id: m.id, rect } : null;
  }
  if (m.type === "parts" && Array.isArray(m.missing) && Array.isArray(m.moved)) {
    const missing = m.missing.slice(0, MAX_COMMENTS).filter((x): x is string => typeof x === "string" && ID.test(x));
    const moved = m.moved.slice(0, MAX_COMMENTS).flatMap((x) => {
      const selector = selectorOf(x?.selector);
      return typeof x?.id === "string" && ID.test(x.id) && selector ? [{ id: x.id as string, selector }] : [];
    });
    return { type: "parts", missing, moved };
  }
  return null;
}

/** Unsent comments, one entry per chat they go to and file. */
export const mockKey = (slug: string, ticketId: string, file: string) => `${MOCKUP_PREFIX}${slug}.${ticketId}.${file}`;

/** A saved comment, checked like a part the page tells: this browser's storage can be changed by hand. */
function savedComment<T extends MockComment>(c: T): T | null {
  const part = partOf(c);
  return part && typeof c.id === "string" && ID.test(c.id) && typeof c.note === "string" ? { ...c, ...part, note: c.note.slice(0, MAX_NOTE) } : null;
}
/** The comments in what the browser saved, at most MAX_COMMENTS. */
export function savedComments<T extends MockComment>(v: unknown): T[] {
  const out: T[] = [];
  for (const x of Array.isArray(v) ? v : []) {
    const c = savedComment<T>(x);
    if (c) out.push(c);
    if (out.length === MAX_COMMENTS) break;
  }
  return out;
}

/** Page text as Markdown shows it word for word, whatever is in it. */
export function code(text: string): string {
  const fence = "`".repeat(Math.max(0, ...[...text.matchAll(/`+/g)].map((m) => m[0].length)) + 1);
  const pad = text.startsWith("`") || text.endsWith("`") ? " " : "";
  return `${fence}${pad}${text}${pad}${fence}`;
}

/** The part in words, for the user: "Button: Pay $60". */
export const partLabel = (p: MockPart) => `${p.kind[0].toUpperCase()}${p.kind.slice(1)}${p.words ? `: ${p.words}` : ""}${p.near ? ` (in ${p.near})` : ""}`;

/** "button `Edit` in `Desk lamp $48 Edit`" */
const named = (kind: string, p: MockPart) => `${kind}${p.words ? ` ${code(p.words)}` : ""}${p.near ? ` in ${code(p.near)}` : ""}`;

/** "Button `Edit` in `Desk lamp $48 Edit`, selector `li > button`": the part as a message to the agent names it. */
export const partLine = (c: MockPart) => `${named(`${c.kind[0].toUpperCase()}${c.kind.slice(1)}`, c)}${c.selector ? `, selector ${code(c.selector)}` : ""}`;

export const count = (n: number) => `${n} comment${n === 1 ? "" : "s"}`;
/** "2 comments not sent": in Outputs, on the row of a file or web page. */
export const unsentLabel = (n: number) => `${count(n)} not sent`;
export const sendLabel = (n: number) => (n ? `Send ${count(n)}` : "Send");
export const sentLabel = (n: number) => `${count(n)} sent to the chat`;

/** The one chat message that hands the comments on a file over. It must name each part by itself. */
export function mockMessage(file: string, comments: MockComment[], missing: ReadonlySet<string> = new Set()): string {
  const parts = comments.map((c, i) => {
    const gone = missing.has(c.id) ? "\n   (This part was no longer on the page when I sent this.)" : "";
    return `${i + 1}. ${partLine(c)}${gone}\n   ${c.note.trim().split("\n").join("\n   ")}`;
  });
  return `My comments on ${code(file)} (${count(comments.length)}). Please handle each one and leave the rest of the page as it is. The parts' words and selectors are copied from the page:\n\n${parts.join("\n\n")}`;
}

/** A comment's line in the question's answer box. */
export const markLine = (m: FormMark) =>
  `${m.n}. On ${code(`mockups/${m.file}`)}, ${named(m.kind, m)}${m.selector ? ` (${code(m.selector)})` : ""}: ${m.note.trim()}`;

/** Where `line` stands in the text as whole lines, or -1. */
function lineAt(text: string, line: string): number {
  for (let i = text.indexOf(line); i >= 0; i = text.indexOf(line, i + 1)) {
    const end = i + line.length;
    if ((i === 0 || text[i - 1] === "\n") && (end === text.length || text[end] === "\n")) return i;
  }
  return -1;
}

interface Boxed { other: string; marks?: FormMark[] }

/**
 * The form's comments. The box decides: what stands there is what gets sent. A comment whose line the user changed or
 * deleted by hand is no longer one (its number leaves the mockup; changed words stay as typed text).
 */
export const marksIn = (a: Boxed): FormMark[] =>
  savedComments<FormMark>(a.marks).filter((m) => typeof m.file === "string" && typeof m.n === "number" && lineAt(a.other, markLine(m)) >= 0);

/** The box and its comments with one added or changed. */
export function saveMark(a: Boxed, mark: Omit<FormMark, "n">): { other: string; marks: FormMark[] } {
  const marks = marksIn(a);
  const old = marks.find((m) => m.id === mark.id);
  if (old) {
    const next = { ...mark, n: old.n };
    const line = markLine(old), at = lineAt(a.other, line);
    return { other: a.other.slice(0, at) + markLine(next) + a.other.slice(at + line.length), marks: marks.map((m) => (m === old ? next : m)) };
  }
  const next = { ...mark, n: Math.max(0, ...marks.map((m) => m.n)) + 1 };
  const before = a.other.trimEnd();
  return { other: `${before}${before ? "\n" : ""}${markLine(next)}`, marks: [...marks, next] };
}

/** The box and its comments without one. */
export function dropMark(a: Boxed, id: string): { other: string; marks: FormMark[] } {
  const marks = marksIn(a);
  const old = marks.find((m) => m.id === id);
  if (!old) return { other: a.other, marks };
  const line = markLine(old), at = lineAt(a.other, line);
  const before = a.other.slice(0, at), after = a.other.slice(at + line.length);
  return { other: after ? before + after.replace(/^\n/, "") : before.replace(/\n$/, ""), marks: marks.filter((m) => m !== old) };
}
