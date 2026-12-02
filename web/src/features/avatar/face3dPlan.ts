// The pure rules behind the 3D faces (face3d.ts, AvatarFace.tsx): which picture size a face gets, when it shows the
// flat animal instead, the keys pictures are kept under, and how a baked strip is played with CSS. No DOM, no WebGL.
import { CLIPS, clipMs, framePxFor, stillTime, type Mood3D } from "./three/clips";
import type { AvatarMood } from "./avatarLook";

/** What the 3D engine says (three/avatar3d.ts Support), and "unknown" before it is loaded. */
export type Support3D = "unknown" | "ok" | "lost" | "off" | "failed";

/** 3D can't be used on this page (missing, turned off, software only, or lost for good): every face is flat. */
export const flatOnly = (s: Support3D): boolean => s === "off" || s === "failed";

/** The picture size (device px, a FRAME_SIZES step) for a face `size` CSS px wide on a screen with this pixel ratio. */
export function pictureSize(size: number, dpr: number): number {
  const r = Number.isFinite(dpr) ? Math.min(3, Math.max(1, dpr)) : 1;
  return framePxFor(Math.round(size * r));
}

/** The key a baked strip is kept under, in memory and across reloads. The artwork version comes first, so a new
 *  version never reads an old picture. */
export const pictureKey = (version: string, animal: string, mood: AvatarMood, px: number): string => `${version}|${animal}|${mood}|${px}`;
/** The version part of a key (keys of other versions are thrown away at start). */
export const keyVersion = (key: string): string => key.slice(0, key.indexOf("|"));

/** What a face draws. live: the 3D view (editor preview, the chat's working row); strip: the baked loop; flat: the
 *  flat animal (3D can't run, or the loop isn't made yet: never an empty circle). */
export type FaceShow = "live" | "strip" | "flat";
export function faceShow(o: { support: Support3D; live: boolean; liveOn: boolean; hasStrip: boolean }): FaceShow {
  if (flatOnly(o.support)) return "flat";
  if (o.live && o.liveOn) return "live";
  return o.hasStrip ? "strip" : "flat";
}

/** The frame shown at rest (reduce motion, and after done or failed have played): the clip's still moment. */
export function stillIndex(mood: Mood3D): number {
  const c = CLIPS[mood];
  return Math.min(c.frames - 1, Math.round(stillTime(mood) * c.fps));
}

/**
 * How to play a strip of `mood` on the element that holds it (the image, frames side by side, inside the round clip):
 * as wide as all its frames, moved left one frame at a time by the `av3-run` keyframes (transform only, so the browser
 * plays it off the main thread). steps(N) with the end jump shows frames 0 … N-1 for the same time each; loops repeat,
 * done and failed play once and fall back to the resting transform, which is the still frame (also what reduce
 * motion shows, as styles.css turns the animation off there).
 */
export function stripStyle(mood: Mood3D): { width: string; transform: string; animation: string } {
  const c = CLIPS[mood];
  const rest = (stillIndex(mood) / c.frames) * 100;
  return {
    width: `${c.frames * 100}%`,
    transform: `translateX(${rest ? `-${+rest.toFixed(4)}%` : "0"})`,
    animation: `av3-run ${clipMs(mood)}ms steps(${c.frames}) ${c.loop ? "infinite" : "1"}`,
  };
}

/** Of the kept pictures, the ones to delete: every other version's, and the least recently used when there are more
 *  than `keep`. */
export function sortKept(entries: { key: string; at: number }[], version: string, keep: number): { drop: string[] } {
  const mine = entries.filter((e) => keyVersion(e.key) === version).sort((a, b) => b.at - a.at);
  const drop = entries.filter((e) => keyVersion(e.key) !== version).map((e) => e.key);
  drop.push(...mine.slice(keep).map((e) => e.key));
  return { drop };
}
