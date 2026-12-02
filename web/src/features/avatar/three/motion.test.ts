import { describe, expect, test } from "bun:test";
import { CLIPS, FRAME_SIZES, MOODS_3D, clipMs, eyeBoost, framePxFor, frameTimes, isMood3D, poseAt, stillTime, stripKey, superSample } from "./motion";

const close = (a: number, b: number) => expect(Math.abs(a - b)).toBeLessThan(1e-9);

describe("clips and frame timing", () => {
  test("every mood has a clip, frames at k / fps, length frames / fps", () => {
    for (const m of MOODS_3D) {
      const c = CLIPS[m], t = frameTimes(m);
      expect(t.length).toBe(c.frames);
      expect(t[0]).toBe(0);
      close(t[1], 1 / c.fps);
      expect(clipMs(m)).toBe(Math.round((c.frames * 1000) / c.fps));
    }
  });
  test("done and failed play once; the rest loop", () => {
    expect(MOODS_3D.filter((m) => !CLIPS[m].loop)).toEqual(["done", "failed"]);
  });
  test("strips stay small: at most 32 frames", () => {
    for (const m of MOODS_3D) expect(CLIPS[m].frames).toBeLessThanOrEqual(32);
  });
});

describe("poses", () => {
  test("loops join up: the pose one clip later is the same", () => {
    for (const m of MOODS_3D.filter((m) => CLIPS[m].loop)) {
      const T = clipMs(m) / 1000;
      for (const t of [0, 0.3, 1.1]) expect(poseAt(m, t + T)).toEqual(poseAt(m, t));
    }
  });
  test("done hops once and rests by its last frame, failed droops and stays", () => {
    const last = (m: "done" | "failed") => frameTimes(m)[CLIPS[m].frames - 1];
    expect(Math.max(...frameTimes("done").map((t) => poseAt("done", t).hop))).toBeGreaterThan(0.1);
    expect(poseAt("done", last("done")).hop).toBe(0);
    expect(poseAt("done", last("done"))).toEqual(poseAt("done", 99));
    expect(poseAt("failed", 0).pitch).toBe(-0);
    close(poseAt("failed", last("failed")).pitch, poseAt("failed", 99).pitch);
    expect(poseAt("failed", 99).pitch).toBeLessThan(-0.25);
  });
  test("idle and thinking blink once a loop; the still frame has open eyes", () => {
    for (const m of ["idle", "thinking"] as const) expect(Math.max(...frameTimes(m).map((t) => poseAt(m, t).blink))).toBeGreaterThan(0.8);
    for (const m of MOODS_3D) expect(poseAt(m, stillTime(m)).blink).toBe(0);
  });
  test("thinking looks up and aside, working bobs, waiting tilts", () => {
    const th = poseAt("thinking", 0);
    expect(th.pitch).toBeGreaterThan(0.1);
    expect(th.yaw).toBeLessThan(-0.1);
    const ys = frameTimes("working").map((t) => poseAt("working", t).y);
    expect(Math.max(...ys) - Math.min(...ys)).toBeGreaterThan(0.02);
    expect(poseAt("waiting", stillTime("waiting")).roll).toBeGreaterThan(0.1);
  });
});

describe("sizes and keys", () => {
  test("frame sizes round up to a step and stop at the biggest", () => {
    expect(framePxFor(20)).toBe(20);
    expect(framePxFor(21)).toBe(24);
    expect(framePxFor(72.4)).toBe(80);
    expect(framePxFor(4000)).toBe(256);
    expect(framePxFor(NaN)).toBe(64);
    for (const s of FRAME_SIZES) expect(framePxFor(s)).toBe(s);
  });
  test("super sampling keeps the drawn size at most 512", () => {
    for (const s of [16, 40, 48, 64, 128, 160, 256, 400, 900]) expect(s * superSample(s) <= 512 || superSample(s) === 1).toBe(true);
    expect(superSample(40)).toBe(3);
    expect(superSample(128)).toBe(2);
    expect(superSample(256)).toBe(1);
  });
  test("eyes grow a little only on small frames", () => {
    expect(eyeBoost(40)).toBeGreaterThan(1);
    expect(eyeBoost(256)).toBe(1);
  });
  test("cache keys tell animal, mood and size apart", () => {
    const keys = new Set([stripKey("fox", "idle", 40), stripKey("fox", "idle", 48), stripKey("fox", "done", 40), stripKey("cat", "idle", 40)]);
    expect(keys.size).toBe(4);
  });
  test("mood names check", () => {
    expect(isMood3D("waiting")).toBe(true);
    expect(isMood3D("sleeping")).toBe(false);
  });
});
