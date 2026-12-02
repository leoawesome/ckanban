// The motion of each mood (one model for baked loops and the live view), frame timing, frame sizes and cache keys.
// Pure: no DOM, no WebGL. The clip table itself is in clips.ts (re-exported here).
import { CLIPS, clipMs, type Mood3D } from "./clips";

export * from "./clips";

/** Eye shape number in the shader (uMood). */
export const MOOD_INDEX: Record<Mood3D, number> = { idle: 0, thinking: 1, working: 2, waiting: 3, done: 4, failed: 5 };

/** The pose of the head and eyes at one moment. Angles in radians, moves in head units. */
export interface Pose {
  /** Turn left and right (positive turns the face to the viewer's right). */
  yaw: number;
  /** Nod (positive looks up). */
  pitch: number;
  /** Tilt (positive tilts the top to the viewer's left). */
  roll: number;
  /** Up and down (breathing, bobbing, drooping). */
  y: number;
  /** The done hop, added on top of y. */
  hop: number;
  /** 0 open, 1 shut. */
  blink: number;
  /** Where the eyes look, in eye sizes. */
  lookX: number;
  lookY: number;
  /** Eye size (waiting eyes swell a little). */
  eye: number;
}

const TAU = Math.PI * 2;
const bump = (t: number, at: number, len: number) => (t > at && t < at + len ? Math.sin((Math.PI * (t - at)) / len) : 0);
const easeOut = (p: number) => 1 - Math.pow(1 - Math.min(Math.max(p, 0), 1), 3);

/** The pose of a mood at t seconds into its clip. Loops repeat every clip length, so the last frame runs into the
 *  first; done and failed settle before their last frame and stay there for any later t. */
export function poseAt(m: Mood3D, t: number): Pose {
  const T = clipMs(m) / 1000;
  const p: Pose = { yaw: 0, pitch: 0, roll: 0, y: 0, hop: 0, blink: 0, lookX: 0, lookY: 0, eye: 1 };
  if (CLIPS[m].loop) t = ((t % T) + T) % T;
  const ph = (TAU * t) / T;
  switch (m) {
    case "idle": // breathes, looks around, blinks once a loop
      p.yaw = 0.12 * Math.sin(ph);
      p.pitch = 0.035 * Math.sin(2 * ph);
      p.y = 0.015 * Math.sin(2 * ph);
      p.lookX = 0.3 * Math.sin(ph);
      p.blink = bump(t, 3.25, 0.375);
      break;
    case "thinking": // looks up and aside, sways a little, blinks
      p.yaw = -0.16 + 0.06 * Math.sin(ph);
      p.pitch = 0.2 + 0.03 * Math.sin(2 * ph);
      p.roll = 0.07 * Math.sin(ph);
      p.blink = bump(t, 2.25, 0.375);
      break;
    case "working": { // bobs twice a loop, eyes scan
      const b = Math.abs(Math.sin(ph));
      p.pitch = -0.1 + 0.03 * b;
      p.y = 0.035 * b;
      p.lookX = 0.25 * Math.sin(ph);
      break;
    }
    case "waiting": { // tilts the head and back, eyes swell
      const w = (1 - Math.cos(ph)) / 2;
      p.pitch = 0.06;
      p.roll = 0.05 + 0.12 * w;
      p.eye = 1 + 0.1 * w;
      break;
    }
    case "done": // one hop, chin up, then rests
      p.pitch = 0.12 * easeOut(t / 0.3);
      p.hop = t < 0.5 ? 0.16 * Math.sin((Math.PI * Math.max(t, 0)) / 0.5) : 0;
      break;
    case "failed": { // droops and stays down
      const e = easeOut(t / 0.6);
      p.yaw = 0.1 * e;
      p.pitch = -0.3 * e;
      p.roll = -0.12 * e;
      p.y = -0.05 * e;
      break;
    }
  }
  return p;
}

/** Pictures (baked strips) turn the head this much (radians) so the 3D shape shows. */
export const PICTURE_YAW = -0.18;

/** Eyes drawn a little bigger on small frames (device px) so the mood still reads at 20 px. */
export const eyeBoost = (px: number): number => (px <= 48 ? 1.25 : px <= 96 ? 1.12 : 1);

/** How many times bigger to draw before shrinking (smooth edges on small frames), so the drawn size stays at most 512. */
export function superSample(px: number): number {
  const s = px <= 48 ? 3 : px <= 160 ? 2 : 1;
  return Math.max(1, Math.min(s, Math.floor(512 / Math.max(px, 1))));
}

export const stripKey = (animal: string, mood: string, framePx: number) => `${animal}|${mood}|${framePx}`;
