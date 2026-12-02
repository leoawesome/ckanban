// The mood clips: which moods there are, how many frames each loop has and how fast it plays, the still moment, and
// the frame sizes pictures are baked at. Pure and tiny: the page imports it at start (../face3dPlan.ts) without the 3D
// module; motion.ts re-exports it.

/** Same names and order as AvatarMood in ../avatarLook. */
export const MOODS_3D = ["idle", "thinking", "working", "waiting", "done", "failed"] as const;
export type Mood3D = (typeof MOODS_3D)[number];
export const isMood3D = (v: unknown): v is Mood3D => typeof v === "string" && (MOODS_3D as readonly string[]).includes(v);

/**
 * One baked clip: `frames` pictures, `fps` a second. A loop repeats; the others (done hops once, failed droops) play
 * once and rest on their last frame, which is the resting pose.
 */
export interface Clip {
  frames: number;
  fps: number;
  loop: boolean;
}
export const CLIPS: Record<Mood3D, Clip> = {
  idle: { frames: 32, fps: 8, loop: true },
  thinking: { frames: 24, fps: 8, loop: true },
  working: { frames: 12, fps: 12, loop: true },
  waiting: { frames: 20, fps: 8, loop: true },
  done: { frames: 12, fps: 15, loop: false },
  failed: { frames: 10, fps: 12.5, loop: false },
};

/** Length of a clip in ms (frames / fps). */
export const clipMs = (m: Mood3D): number => Math.round((CLIPS[m].frames * 1000) / CLIPS[m].fps);
/** The time (s) of each frame of a clip: frame k at k / fps. */
export const frameTimes = (m: Mood3D): number[] => Array.from({ length: CLIPS[m].frames }, (_, k) => k / CLIPS[m].fps);

/** The moment shown as the still frame (reduce motion): eyes open, at rest. */
export function stillTime(m: Mood3D): number {
  if (m === "waiting") return clipMs(m) / 2000;
  if (m === "done" || m === "failed") return clipMs(m) / 1000;
  return 0;
}

/** Frame sizes (device px) the bakes use: a size asked for is rounded up to one of these, so the cache stays small. */
export const FRAME_SIZES = [16, 20, 24, 28, 32, 40, 48, 56, 64, 72, 80, 96, 112, 128, 160, 192, 256] as const;
export function framePxFor(px: number): number {
  const want = Math.ceil(Number.isFinite(px) ? px : 64);
  return FRAME_SIZES.find((s) => s >= want) ?? FRAME_SIZES[FRAME_SIZES.length - 1];
}
