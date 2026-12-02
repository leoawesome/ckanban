import { describe, expect, test } from "bun:test";
import { faceShow, flatOnly, keyVersion, pictureKey, pictureSize, sortKept, stillIndex, stripStyle } from "./face3dPlan";
import { CLIPS, FRAME_SIZES, MOODS_3D } from "./three/clips";

describe("which picture a face gets", () => {
  test("CSS size × pixel ratio, rounded up to a bake size", () => {
    expect(pictureSize(20, 1)).toBe(20);
    expect(pictureSize(20, 2)).toBe(40);
    expect(pictureSize(18, 2)).toBe(40); // 36 → 40
    expect(pictureSize(36, 2)).toBe(72);
    expect(pictureSize(44, 3)).toBe(160); // 132 → 160
    expect(pictureSize(48, 2)).toBe(96);
  });
  test("odd pixel ratios are clamped to 1…3; huge faces stop at the biggest size", () => {
    expect(pictureSize(20, 0.5)).toBe(20);
    expect(pictureSize(20, NaN)).toBe(20);
    expect(pictureSize(20, 8)).toBe(64); // 60
    expect(pictureSize(400, 2)).toBe(FRAME_SIZES[FRAME_SIZES.length - 1]);
  });
});

describe("flat fallback", () => {
  const base = { live: false, liveOn: false, hasStrip: true };
  test("no 3D (missing, turned off, software only, lost for good): always flat", () => {
    for (const support of ["off", "failed"] as const) {
      expect(flatOnly(support)).toBe(true);
      expect(faceShow({ ...base, support })).toBe("flat");
      expect(faceShow({ support, live: true, liveOn: true, hasStrip: true })).toBe("flat");
    }
  });
  test("a loop not made yet shows the flat animal, never an empty tile", () => {
    for (const support of ["unknown", "ok", "lost"] as const) {
      expect(faceShow({ ...base, support, hasStrip: false })).toBe("flat");
      expect(faceShow({ ...base, support })).toBe("strip");
    }
  });
  test("a kept picture shows before the 3D module has even loaded (unknown), and while the context is briefly lost", () => {
    expect(faceShow({ ...base, support: "unknown" })).toBe("strip");
    expect(faceShow({ ...base, support: "lost" })).toBe("strip");
  });
  test("live faces are live once their view runs; before that, the strip or the flat animal", () => {
    expect(faceShow({ support: "ok", live: true, liveOn: true, hasStrip: false })).toBe("live");
    expect(faceShow({ support: "ok", live: true, liveOn: false, hasStrip: true })).toBe("strip");
    expect(faceShow({ support: "ok", live: true, liveOn: false, hasStrip: false })).toBe("flat");
  });
});

describe("cache keys", () => {
  test("version first, then animal, mood and size; each part changes the key", () => {
    const k = pictureKey("v1", "fox", "idle", 40);
    expect(k).toBe("v1|fox|idle|40");
    expect(keyVersion(k)).toBe("v1");
    const others = [pictureKey("v2", "fox", "idle", 40), pictureKey("v1", "cat", "idle", 40), pictureKey("v1", "fox", "done", 40), pictureKey("v1", "fox", "idle", 48)];
    expect(new Set([k, ...others]).size).toBe(5);
  });
  test("kept pictures: other versions dropped, and the least recently used beyond the cap", () => {
    const e = (key: string, at: number) => ({ key, at });
    const entries = [e("old|fox|idle|40", 9), e("v|fox|idle|40", 1), e("v|cat|idle|40", 3), e("v|dog|idle|40", 2), e("v|owl|idle|40", 4)];
    expect(sortKept(entries, "v", 3)).toEqual({ drop: ["old|fox|idle|40", "v|fox|idle|40"] });
    expect(sortKept(entries, "v", 10)).toEqual({ drop: ["old|fox|idle|40"] });
    expect(sortKept([], "v", 10)).toEqual({ drop: [] });
  });
});

describe("playing a strip with CSS", () => {
  test("as wide as its frames; steps(frames) through one keyframes; loops repeat, done and failed play once", () => {
    for (const m of MOODS_3D) {
      const c = CLIPS[m], s = stripStyle(m);
      expect(s.width).toBe(`${c.frames * 100}%`);
      expect(s.animation).toContain(`av3-run `);
      expect(s.animation).toContain(`steps(${c.frames})`);
      expect(s.animation.endsWith(c.loop ? "infinite" : " 1")).toBe(true);
    }
  });
  test("the resting transform is the still frame: the first for most loops, the middle of waiting, the last of done and failed", () => {
    expect(stillIndex("idle")).toBe(0);
    expect(stripStyle("idle").transform).toBe("translateX(0)");
    expect(stillIndex("waiting")).toBe(10);
    expect(stripStyle("waiting").transform).toBe("translateX(-50%)");
    expect(stillIndex("done")).toBe(CLIPS.done.frames - 1);
    expect(stillIndex("failed")).toBe(CLIPS.failed.frames - 1);
    expect(stripStyle("failed").transform).toBe("translateX(-90%)");
  });
});
