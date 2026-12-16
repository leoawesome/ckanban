// The floating AI chats' plain rules: which AI a chat is on, the names and lines the faces show, which faces fit, the
// chooser's order and the "new reply" dots. No React here (useFloatingAis.ts holds the state).
import { DEFAULT_CHAT_AI, type FloatingAi } from "../../lib/api/types/floatingAis";
import { botName, type NamedBot, type SavedAvatars } from "../avatar/avatarLook";

/** What these rules read of a quick chat (its full type pulls in code only a browser has). */
export interface ChatLike { id: string; ai?: string | null; running: boolean; frontDesk?: unknown }

/** The AI a chat runs on: its `ai`, or Claude A for every chat made before chats had one. */
export const chatAiId = (c: Pick<ChatLike, "ai">): string => c.ai || DEFAULT_CHAT_AI;

/** The bot whose face and name an AI wears ("claude" for every Claude account). */
export const aiBot = (ai: Pick<FloatingAi, "kind">): NamedBot => ai.kind;

/** The bot of an AI id when the list hasn't loaded (claude:b gives claude). */
export const botOfId = (id: string): NamedBot =>
  id.startsWith("claude:") ? "claude" : id === "codex" || id === "gemini" || id === "grok" ? id : "claude";

/** "Claude B" (the user's name for Claude, then the account letter), "Codex"... */
export function aiName(ai: Pick<FloatingAi, "kind" | "letter" | "name">, saved?: SavedAvatars | null): string {
  if (ai.kind !== "claude") return botName(saved, ai.kind);
  return ai.letter ? `${botName(saved, "claude")} ${ai.letter}` : botName(saved, "claude");
}

/** The line under an AI's name: what it is and, when known, that it is signed out. */
export function aiLine(ai: Pick<FloatingAi, "kind" | "letter" | "signedIn">): string {
  const what = ai.kind === "claude" ? (ai.letter ? `Claude · account ${ai.letter}` : "Claude") : ai.kind === "codex" ? "Codex · OpenAI" : ai.kind === "gemini" ? "Gemini · Google" : "Grok · xAI";
  return ai.signedIn === false ? `${what} · signed out` : what;
}

/** The AIs that float, in the chosen order. */
export const floatingOnly = (ais: FloatingAi[]): FloatingAi[] => ais.filter((a) => a.floating);

/**
 * The AI a chat opens on when none is named: the first one that floats, else the first on this Mac (a chat can be
 * opened from ⋯ or C with every face switched off). Null while the list hasn't loaded.
 */
export function firstAi(ais: FloatingAi[] | null): FloatingAi | null {
  if (!ais?.length) return null;
  return ais.find((a) => a.floating) ?? ais[0];
}

/** What the chooser saves: the switched-off ids and the whole order (the server keeps the ids of AIs not here now). */
export const choiceOf = (ais: FloatingAi[]): { off: string[]; order: string[] } => ({
  off: ais.filter((a) => !a.floating).map((a) => a.id),
  order: ais.map((a) => a.id),
});

/** The list with one AI switched on or off. */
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
 * The "new reply" dots: a chat that was replying and stopped while its AI's chat isn't the one open gives its AI a dot.
 * `running` keeps what each chat was last seen doing (chat id to running); returns the AI to mark, or null.
 */
export function replyLanded(running: Map<string, boolean>, chat: ChatLike, openAi: string | null): string | null {
  const was = running.get(chat.id) ?? false;
  running.set(chat.id, chat.running);
  if (chat.frontDesk || !was || chat.running) return null;
  const ai = chatAiId(chat);
  return ai === openAi ? null : ai;
}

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
export function chatPlace({ width, height, cover, faces, big, box }: {
  width: number; height: number; cover: number; faces: boolean; big: boolean; box: { left: number; top: number } | null;
}): { right: number; width: number; bottom: number } {
  const want = Math.min(big ? CHAT_BIG_W : CHAT_W, width - 2 * EDGE);
  const facesRight = Math.min(cover + EDGE, width - FACE - EDGE);
  const beside = faces ? facesRight + FACE + EDGE : cover + EDGE;
  const room = width - beside - EDGE;
  if (room >= CHAT_MIN_W) return { right: beside, width: Math.min(want, room), bottom: EDGE };
  const left = Math.max(EDGE, Math.min(faces ? width - facesRight + EDGE : EDGE, width - EDGE - CHAT_MIN_W));
  const toBox = box ? box.left - EDGE - left : 0;
  if (toBox >= CHAT_MIN_W) {
    const w = Math.min(want, toBox);
    return { right: width - left - w, width: w, bottom: EDGE };
  }
  const w = Math.min(want, width - EDGE - left);
  const over = box && left + w > box.left;
  return { right: width - left - w, width: w, bottom: over ? Math.max(EDGE, height - box.top + EDGE) : EDGE };
}
