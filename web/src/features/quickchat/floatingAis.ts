// The floating chats' plain rules: who a chat is with, the names, lines and states the faces show, which faces fit, the
// chooser's order and the "new reply" dots. No React here (useFloatingAis.ts holds the state).
import { DEFAULT_CHAT_AI, type FloatingAi } from "../../lib/api/types/floatingAis";
import { botName, type NamedBot, type SavedAvatars } from "../avatar/avatarLook";
import { deskMate, type DeskMate, type DeskState } from "../desk/desk";
import { clockTime } from "../usage/limitText";

/** What these rules read of a quick chat (its full type pulls in code only a browser has). */
export interface ChatLike {
  id: string; face: string; running: boolean;
  /** A teammate's home chat, shown on the Chat page and never by a face. */
  botId?: string;
}

/** The floating settings endpoint also returns raw Agents. Only saved identities can start chats. */
export function chatBots(ais: FloatingAi[] | null, mates?: { name: string }[]) {
  if (!mates || !ais) return null;
  const ids = new Set(mates.map(m => `teammate:${m.name}`));
  return ais.filter(a => ids.has(a.id));
}

/** A face id kept in this browser before every Claude account shared one face (`claude:b`) as it is now. */
export const faceId = (id: string): string => (id.startsWith("claude:") ? DEFAULT_CHAT_AI : id);

/** Keep the manual choice across reloads. A revision also catches A to B to A while the page was closed. */
export function askFace(ais: FloatingAi[] | null, saved: string, revision: number, starter?: string | null): string {
  const [version, id] = saved.includes("|") ? saved.split("|") : ["0", saved];
  const manual = Number(version) === revision && id ? faceId(id) : null;
  if (manual && (!ais || ais.some((a) => a.id === manual))) return manual;
  return starter ?? firstAi(ais)?.id ?? "";
}

/** The AI a face id runs on, as far as the id says (a teammate's AI comes with the list). */
export const kindOfId = (id: string): NamedBot => (id === "codex" || id === "gemini" || id === "grok" ? id : "claude");

/** The plain name of a face: the teammate's, else the software label for legacy data. */
export const aiName = (ai: Pick<FloatingAi, "kind" | "teammate" | "name">, saved?: SavedAvatars | null): string =>
  ai.teammate ? ai.name : botName(saved, ai.kind);

export function faceMate(ai: Pick<FloatingAi, "id" | "kind" | "teammate" | "name">, saved?: SavedAvatars | null): DeskMate {
  const id = ai.id.startsWith("teammate:") ? ai.id.slice(9) : ai.teammate ?? "";
  return { ...deskMate(id, { name: ai.name, saved }), handle: ai.teammate ?? id };
}

/** Resting: out of usage (an AI that is signed out or missing can't come back by itself). */
export const rests = (ai: Pick<FloatingAi, "canWork" | "restsTill" | "why">): boolean =>
  !ai.canWork && (!!ai.restsTill || /out of usage/.test(ai.why ?? ""));

export const faceState = (ai: Pick<FloatingAi, "canWork" | "restsTill" | "why">, unread = false): DeskState =>
  unread ? "done" : rests(ai) ? "resting" : "plain";

/** "resting until 17:00", "signed out"...; null when it can answer. */
export function cantLine(ai: Pick<FloatingAi, "canWork" | "restsTill" | "why" | "signedIn">, now = Date.now()): string | null {
  if (ai.signedIn === false) return "signed out";
  if (ai.canWork) return null;
  if (rests(ai)) return ai.restsTill ? `resting until ${clockTime(ai.restsTill, now)}` : "resting";
  return ai.why;
}

const MAKERS: Record<FloatingAi["kind"], string> = { claude: "Claude · Anthropic", codex: "Codex · OpenAI", gemini: "Gemini · Google", grok: "Grok · xAI" };

/** The line under a name: that it can't answer now, else what it does (an AI's own: which AI it is). */
export function aiLine(ai: FloatingAi, now = Date.now()): string {
  const cant = cantLine(ai, now);
  if (cant) return cant[0].toUpperCase() + cant.slice(1);
  return ai.does || MAKERS[ai.kind];
}

/** The ones that float, in the chosen order. */
export const floatingOnly = (ais: FloatingAi[]): FloatingAi[] => ais.filter((a) => a.floating);

/**
 * The one a chat opens on when none is named: the first one that floats, else the first of the list (a chat can be
 * opened from ⋯ or C with every face switched off). Null while the list hasn't loaded.
 */
export function firstAi(ais: FloatingAi[] | null): FloatingAi | null {
  if (!ais?.length) return null;
  return ais.find((a) => a.floating) ?? ais[0];
}

/** What the chooser saves: the AIs switched off, the other teammates switched on, and the whole order (the server keeps
 * the ids that aren't here now). */
export const choiceOf = (ais: FloatingAi[], before: FloatingAi[]) => ({
  expected: before.map((a): [string, boolean] => [a.id, a.floating]),
  off: ais.filter((a) => !a.id.startsWith("teammate:") && !a.floating).map((a) => a.id),
  on: ais.filter((a) => a.id.startsWith("teammate:") && a.floating).map((a) => a.id),
  order: ais.map((a) => a.id),
});

/** The list with one face switched on or off. */
export const withFloating = (ais: FloatingAi[], id: string, on: boolean): FloatingAi[] =>
  ais.map((a) => (a.id === id ? { ...a, floating: on } : a));

/** The list with the item at `from` moved to `to` (both clamped). */
export function moveItem<T>(list: T[], from: number, to: number): T[] {
  if (from < 0 || from >= list.length) return list;
  const at = Math.max(0, Math.min(list.length - 1, to));
  if (at === from) return list;
  const next = list.slice();
  const [it] = next.splice(from, 1);
  next.splice(at, 0, it);
  return next;
}

/**
 * How many faces fit in a column `height` px tall, each `step` px (face plus gap); at least one.
 * The faces sit in the window's height under the top bar (FloatingChats.tsx measures it).
 */
export const facesFit = (height: number, step: number): number => Math.max(1, Math.floor(height / step));

/** The faces shown and the ones folded into "+N": when they don't all fit, the last place goes to "+N". */
export function foldFaces<T>(list: T[], fit: number): { shown: T[]; folded: T[] } {
  if (list.length <= fit) return { shown: list, folded: [] };
  const keep = Math.max(1, fit - 1);
  return { shown: list.slice(0, keep), folded: list.slice(keep) };
}

/**
 * The "new reply" dots: a chat that was replying and stopped while its face's chat isn't the one open gives that face
 * a dot. `seen` keeps what each chat was last seen doing (chat id to its face and whether it replies); returns the face
 * to mark, or null. A home chat is left out: its reply stands on the Chat page, and the face's window doesn't show it.
 */
export function replyLanded(seen: Map<string, ChatLike>, chat: ChatLike, openAi: string | null): string | null {
  if (chat.botId) return null;
  const was = seen.get(chat.id)?.running ?? false;
  seen.set(chat.id, { id: chat.id, face: chat.face, running: chat.running });
  if (!was || chat.running) return null;
  return chat.face === openAi ? null : chat.face;
}

/** The faces with a chat still replying, leaving out the one whose chat is open (its window shows the reply). */
export function thinkingFaces(seen: Map<string, ChatLike>, openAi: string | null): Set<string> {
  const out = new Set<string>();
  for (const c of seen.values()) if (c.running && c.face !== openAi) out.add(c.face);
  return out;
}

/** What a face says besides its name: replying wins over a new reply, so the dot waits until nothing replies. */
export type FaceNews = "thinking" | "new reply" | null;
export const faceNews = (id: string, thinking: Set<string>, fresh: Set<string>): FaceNews =>
  thinking.has(id) ? "thinking" : fresh.has(id) ? "new reply" : null;

/** The same sets as equal (the faces skip a redraw when a reply's progress changes nothing). */
export const sameSet = (a: Set<string>, b: Set<string>): boolean => a.size === b.size && [...a].every((x) => b.has(x));

/** The gap round the faces and the window (--sp-5), a face (--ai-face), the window's widths (--ai-chat-w, --ai-chat-big-w). */
const EDGE = 16;
const FACE = 52;
const CHAT_W = 400;
const CHAT_BIG_W = 680;
/** The narrowest the window gets before it moves over the ticket panel instead. */
const CHAT_MIN_W = 320;

/**
 * Where the chat window goes, in px from the window's right and bottom edges. Beside the faces (left of them), narrower
 * when the room there is tight. With under CHAT_MIN_W left (a wide ticket on a small screen) it goes right of the faces
 * over the ticket panel, and stays clear of the ticket's message box (`box`, its top left corner): it ends before the
 * box when the details column leaves room for that, else it sits above the box.
 */
export function chatPlace({ width, height, cover, faces, big, box, from = 0 }: {
  width: number; height: number; cover: number; faces: boolean; big: boolean; box: { left: number; top: number } | null;
  /** What the icon column takes at the left. */
  from?: number;
}): { right: number; width: number; bottom: number } {
  const want = Math.min(big ? CHAT_BIG_W : CHAT_W, width - from - 2 * EDGE);
  const facesRight = Math.min(cover + EDGE, width - FACE - EDGE);
  const beside = faces ? facesRight + FACE + EDGE : cover + EDGE;
  const room = width - from - beside - EDGE;
  if (room >= CHAT_MIN_W) return { right: beside, width: Math.min(want, room), bottom: EDGE };
  const left = Math.max(from + EDGE, Math.min(faces ? width - facesRight + EDGE : EDGE, width - EDGE - CHAT_MIN_W));
  const toBox = box ? box.left - EDGE - left : 0;
  if (toBox >= CHAT_MIN_W) {
    const w = Math.min(want, toBox);
    return { right: width - left - w, width: w, bottom: EDGE };
  }
  const w = Math.min(want, width - EDGE - left);
  const over = box && left + w > box.left;
  return { right: width - left - w, width: w, bottom: over ? Math.max(EDGE, height - box.top + EDGE) : EDGE };
}
