// What the desk parts share: who a teammate is (plain props, nothing is fetched here), the states a face can show and
// their words, and the progress line's pieces. Pure: no DOM, no React.
import { AI_LOOKS, avatarFor, isNamedBot, type AvatarAnimal, type AvatarLook, type AvatarWho, type FaceMood, type SavedAvatars } from "../avatar/avatarLook";

/** A teammate as the desk parts draw it. `deskMate` makes one from a handle and the saved looks. */
export interface DeskMate {
  /** Without the @ ("claude", "qa-lead"). */
  handle: string;
  /** The plain name, only used on the close-up desk's nameplate ("Claude"). */
  name?: string;
  look: AvatarLook;
  /** The look of the AI it runs on now. Its badge shows only when its animal differs from the face's. */
  aiLook?: AvatarLook | null;
}

/**
 * plain: here, nothing going on. working. resting: its AI's credit is used up and it carries on by itself.
 * needs: it waits for the user's answer. choose: it rests and the user must pick who carries on.
 * meeting: in a meeting. done: it finished.
 */
export type DeskState = "plain" | "working" | "resting" | "needs" | "choose" | "meeting" | "done";
export const DESK_STATES: readonly DeskState[] = ["plain", "working", "resting", "needs", "choose", "meeting", "done"];

/** The state in words, for screen readers where no visible word says it ("" for plain). */
export const STATE_WORDS: Record<DeskState, string> = {
  plain: "", working: "working", resting: "resting", needs: "needs you", choose: "resting, needs you", meeting: "in a meeting", done: "done",
};

/** The 3D animal's mood per state. Resting is the still, greyed idle face under the clock; a meeting has no mood. */
export const FACE_MOODS: Record<DeskState, FaceMood> = {
  plain: "idle", working: "working", resting: "paused", needs: "waiting", choose: "waiting", meeting: "idle", done: "done",
};

/** The smallest flat face that gets a pose (laptop, hand up, headphones); smaller ones show the animal and one corner mark. */
export const POSE_FROM = 48;

/** The teammate to draw for a handle: its saved or default face, and its AI's current one for the badge. */
export function deskMate(who: AvatarWho, o: { ai?: string | null; name?: string; saved?: SavedAvatars | null } = {}): DeskMate {
  const handle = typeof who === "string" ? who.replace(/^@/, "") : who.handle;
  return {
    handle, name: o.name, look: avatarFor(who, o.saved),
    aiLook: o.ai && isNamedBot(o.ai) ? { ...AI_LOOKS[o.ai], ...avatarFor(o.ai, o.saved) } : null,
  };
}

/** The AI badge's look, or null when it would show the same animal as the face. */
export const badgeLook = (m: Pick<DeskMate, "look" | "aiLook">): AvatarLook | null => (m.aiLook && m.aiLook.animal !== m.look.animal ? m.aiLook : null);

/** "@qa" and, when a state is given, its word: "@qa, resting". */
export const mateWords = (m: Pick<DeskMate, "handle">, state: DeskState = "plain"): string => `@${m.handle}${STATE_WORDS[state] ? `, ${STATE_WORDS[state]}` : ""}`;

/** "@a", "@a and @b", "@a, @b and @c". */
export function handleList(mates: Pick<DeskMate, "handle">[]): string {
  const n = mates.map((m) => `@${m.handle}`);
  return n.length < 2 ? n.join("") : `${n.slice(0, -1).join(", ")} and ${n[n.length - 1]}`;
}

/** What the step on now looks like on the edge. working: blue and pulsing. waiting: blue and still (a meeting).
 *  idle: wood, nothing is going on (finished, stopped). */
export type EdgeKind = "working" | "waiting" | "resting" | "needs" | "idle";
/** One stretch of the desk's edge: done (green), now (the step on now), or wood. `n`: how many steps it stands for. */
export interface EdgePiece { kind: "done" | "now" | "wood"; n: number }
/** More steps than this are drawn as one stretch per kind: single pieces would be thinner than the gaps. */
const MAX_PIECES = 20, MAX_PIECES_MINI = 10;

/** The pieces of the edge for `done` of `steps` steps. No steps: one plain piece of wood. */
export function edgePieces(steps: number, done: number, mini = false): EdgePiece[] {
  const all = Math.max(0, Math.floor(steps) || 0);
  if (!all) return [{ kind: "wood", n: 1 }];
  const d = Math.min(all, Math.max(0, Math.floor(done) || 0));
  if (all > (mini ? MAX_PIECES_MINI : MAX_PIECES)) {
    const parts: EdgePiece[] = [{ kind: "done", n: d }, { kind: "now", n: d < all ? 1 : 0 }, { kind: "wood", n: Math.max(0, all - d - 1) }];
    return parts.filter((p) => p.n > 0);
  }
  return Array.from({ length: all }, (_, i) => ({ kind: i < d ? "done" : i === d ? "now" : "wood", n: 1 }));
}

/** The paws on the close-up desk, per animal. Artwork colours, like animals.ts: not UI colours, so not tokens. */
export const PAWS: Record<AvatarAnimal, string> = {
  penguin: "#283042", lion: "#f2b04c", tiger: "#f08a24", fox: "#4a2c1c", panda: "#1d1f24", owl: "#8d5f32",
  cat: "#4a4f5c", bear: "#75492a", rabbit: "#f4f1ea", koala: "#8e9aa6", frog: "#5bbf5a", dog: "#d9a066",
};
