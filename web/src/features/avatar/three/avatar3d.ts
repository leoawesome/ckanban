// The 3D avatar engine: one shared WebGL context for the whole page, baked mood loops as image strips, live views,
// and the check that says whether 3D works. Load it with import("./three/avatar3d"); see README.md.
import { ANIMALS_3D, isAnimal3D, type Animal3DName } from "./animals3d";
import { lin, packAnimal, type Packed } from "./pack";
import { shrinkFrame } from "./pixels";
import { CAM_DIST, CAM_TAN, FS, VS } from "./shader";
import { CLIPS, MOOD_INDEX, PICTURE_YAW, eyeBoost, clipMs, frameTimes, framePxFor, isMood3D, poseAt, stillTime, stripKey, superSample, type Mood3D, type Pose } from "./motion";

export { ANIMALS_3D, ANIMALS_3D_NAMES, type Animal3DName } from "./animals3d";
export { CLIPS, MOODS_3D, clipMs, framePxFor, type Mood3D } from "./motion";

/** ok: 3D works. lost: the context was lost and may come back (keep showing pictures you have). off: no WebGL (missing
 *  or turned off). failed: the shader or the first test picture failed, or a lost context did not come back. */
export type Support = "unknown" | "ok" | "lost" | "off" | "failed";
export interface Strip {
  /** One image (blob: URL), the frames side by side. */
  url: string;
  /** The same image as a PNG, to keep across reloads. */
  blob: Blob;
  frames: number;
  /** Size of one frame in device px. */
  framePx: number;
  durationMs: number;
  /** false: plays once and rests on the last frame (done, failed). */
  loop: boolean;
}
export interface LiveView {
  set(next: { animal?: string; mood?: string }): void;
  destroy(): void;
}

/** A lost context that isn't back after this long counts as failed. */
const LOST_GRACE_MS = 3000;
/** Most px the shared canvas draws (a bigger live view is scaled up from this). */
const MAX_RENDER = 512;

let support: Support = "unknown";
let reason = "";
let glCanvas: HTMLCanvasElement | null = null;
let gl: WebGLRenderingContext | null = null;
let U: Record<string, WebGLUniformLocation | null> = {};
let shown = "";
let lostTimer: ReturnType<typeof setTimeout> | undefined;
const listeners = new Set<(s: Support) => void>();
const packs = new Map<Animal3DName, Packed>();

function setSupport(s: Support, why = "") {
  if (s === support) return;
  support = s;
  reason = why;
  for (const fn of listeners) fn(s);
  if (s === "ok") {
    pump();
    redrawAll();
  }
  if (s === "off" || s === "failed") dropQueue(new Error(`3D avatars are unavailable: ${why}`));
  if (views.size) kick();
}

/** Whether 3D works now, and why not. */
export function status(): { support: Support; reason: string } {
  return { support, reason };
}
/** Calls fn whenever support changes (ok → lost → ok or failed). Returns the unsubscribe. */
export function onSupport(fn: (s: Support) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Makes the shared context on first use and checks it draws; true when 3D works. Safe to call often. */
export function start(): boolean {
  if (support !== "unknown") return support === "ok";
  if (typeof document === "undefined") {
    setSupport("off", "no page");
    return false;
  }
  const c = document.createElement("canvas");
  c.width = c.height = 64;
  let ctx: WebGLRenderingContext | null = null;
  try {
    // Software-only WebGL takes seconds to build the shader on the main thread: flat animals are better there.
    const opts = { alpha: true, premultipliedAlpha: true, antialias: false, depth: false, stencil: false, preserveDrawingBuffer: false };
    ctx = c.getContext("webgl", { ...opts, powerPreference: "low-power", failIfMajorPerformanceCaveat: true });
  } catch {}
  const info = ctx?.getExtension("WEBGL_debug_renderer_info");
  if (ctx && info && /swiftshader|llvmpipe|softpipe|software/i.test(String(ctx.getParameter(info.UNMASKED_RENDERER_WEBGL)))) {
    ctx.getExtension("WEBGL_lose_context")?.loseContext();
    ctx = null;
  }
  if (!ctx) {
    setSupport("off", "WebGL is missing, turned off or software only");
    return false;
  }
  glCanvas = c;
  gl = ctx;
  c.addEventListener("webglcontextlost", (e) => {
    e.preventDefault(); // lets the browser give it back
    shown = "";
    setSupport("lost", "the 3D context was lost");
    clearTimeout(lostTimer);
    lostTimer = setTimeout(() => {
      if (support === "lost") setSupport("failed", "the 3D context was lost and not restored");
    }, LOST_GRACE_MS);
  });
  c.addEventListener("webglcontextrestored", () => {
    clearTimeout(lostTimer);
    if (support !== "lost") return;
    const err = setup();
    if (err) setSupport("failed", err);
    else setSupport("ok");
  });
  const err = setup();
  if (err) {
    setSupport("failed", err);
    return false;
  }
  setSupport("ok");
  return true;
}

/** Builds the program and checks a test picture: a solid middle and a clear corner. Returns an error or "". */
/** Starts if needed; true while 3D works or is briefly lost (work waits for the context to come back). */
const usable = () => start() || support === "lost";

function setup(): string {
  const g = gl!;
  try {
    const sh = (type: number, src: string) => {
      const s = g.createShader(type)!;
      g.shaderSource(s, src);
      g.compileShader(s);
      if (!g.getShaderParameter(s, g.COMPILE_STATUS) && !g.isContextLost()) throw new Error(`shader: ${g.getShaderInfoLog(s) || "did not compile"}`);
      return s;
    };
    const pr = g.createProgram()!;
    g.attachShader(pr, sh(g.VERTEX_SHADER, VS));
    g.attachShader(pr, sh(g.FRAGMENT_SHADER, FS));
    g.linkProgram(pr);
    if (!g.getProgramParameter(pr, g.LINK_STATUS)) throw new Error(`shader: ${g.getProgramInfoLog(pr) || "did not link"}`);
    g.useProgram(pr);
    g.bindBuffer(g.ARRAY_BUFFER, g.createBuffer());
    g.bufferData(g.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), g.STATIC_DRAW);
    const at = g.getAttribLocation(pr, "a");
    g.enableVertexAttribArray(at);
    g.vertexAttribPointer(at, 2, g.FLOAT, false, 0, 0);
    g.disable(g.BLEND);
    U = {};
    for (const n of ["uRes", "uPx", "uMood", "uRot", "uOff", "uN", "uP[0]", "uS[0]", "uC[0]", "uQ[0]", "uEye", "uEyeCol", "uRim", "uBlink", "uLook", "uEyeScale"])
      U[n.replace("[0]", "")] = g.getUniformLocation(pr, n);
    shown = "";
    // Test picture: some drivers compile the shader and still draw nothing.
    const px = 24;
    draw("fox", "idle", poseAt("idle", 0), px, 0);
    const mid = new Uint8Array(4), corner = new Uint8Array(4);
    g.readPixels(px / 2, px / 2, 1, 1, g.RGBA, g.UNSIGNED_BYTE, mid);
    g.readPixels(0, px - 1, 1, 1, g.RGBA, g.UNSIGNED_BYTE, corner);
    if (g.isContextLost()) return "the 3D context was lost";
    if (mid[3] < 250 || mid[0] + mid[1] + mid[2] < 60 || corner[3] > 40) return "the test picture came out wrong";
    return "";
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

/** Draws one picture into the bottom-left px × px of the shared canvas. */
function draw(animal: Animal3DName, mood: Mood3D, p: Pose, px: number, yaw0: number, shownPx = px) {
  const g = gl!, c = glCanvas!;
  if (c.width < px) c.width = c.height = Math.min(MAX_RENDER, Math.ceil(px / 64) * 64);
  g.viewport(0, 0, px, px);
  if (shown !== animal) {
    const an = ANIMALS_3D[animal];
    let pk = packs.get(animal);
    if (!pk) packs.set(animal, (pk = packAnimal(an)));
    g.uniform1i(U.uN, pk.n);
    g.uniform4fv(U.uP, pk.P);
    g.uniform4fv(U.uS, pk.S);
    g.uniform4fv(U.uC, pk.C);
    g.uniform4fv(U.uQ, pk.Q);
    g.uniform3fv(U.uEye, an.eye);
    g.uniform3fv(U.uEyeCol, lin(an.eyeColor));
    g.uniform3fv(U.uRim, lin(an.rim));
    shown = animal;
  }
  g.uniform2f(U.uRes, px, px);
  g.uniform1f(U.uPx, (2 * CAM_TAN * CAM_DIST) / px);
  g.uniform1f(U.uMood, MOOD_INDEX[mood]);
  g.uniform3f(U.uRot, p.yaw + yaw0, p.pitch, p.roll);
  g.uniform3f(U.uOff, 0, p.y + p.hop, 0);
  g.uniform1f(U.uBlink, p.blink);
  g.uniform2f(U.uLook, p.lookX, p.lookY);
  g.uniform1f(U.uEyeScale, p.eye * eyeBoost(shownPx));
  g.drawArrays(g.TRIANGLES, 0, 3);
}

/** Copies the last picture (px × px, drawn at the bottom-left) into a 2D canvas. */
function copyTo(ctx: CanvasRenderingContext2D, px: number, dx: number, dy: number, size: number) {
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(glCanvas!, 0, glCanvas!.height - px, px, px, dx, dy, size, size);
}

// ---- Baking: strips, a few frames per slice so typing and scrolling stay smooth ----

interface Job {
  animal: Animal3DName;
  mood: Mood3D;
  framePx: number;
  times: number[];
  next: number;
  /** The 2D canvas the frames go into: made when the job starts drawing (not when queued), freed when it is done. */
  canvas: HTMLCanvasElement | null;
  ctx: CanvasRenderingContext2D | null;
  buf: Uint8Array;
  resolve: (png: Blob) => void;
  reject: (e: Error) => void;
}
const queue: Job[] = [];
// Bounded: keys use FRAME_SIZES, so at most 12 animals × 6 moods × 17 sizes; a page uses a few.
const strips = new Map<string, Promise<Strip>>();
let pumping = false;
/** Most ms of drawing per slice before giving the page its turn. */
const SLICE_MS = 6;

/** Runs fn as a background task: after input and rendering (scheduler.postTask where there is one). */
function later(fn: () => void) {
  const sch = (globalThis as { scheduler?: { postTask?: (cb: () => void, o: { priority: string }) => unknown } }).scheduler;
  if (sch?.postTask) sch.postTask(fn, { priority: "background" });
  else setTimeout(fn, 1);
}

function pump() {
  if (pumping || !queue.length || support !== "ok") return;
  pumping = true;
  later(slice);
}

function slice() {
  pumping = false;
  if (support !== "ok") return; // restarts when the context is back
  const t0 = performance.now();
  do {
    const j = queue[0];
    if (!j.ctx) {
      const canvas = document.createElement("canvas");
      canvas.width = j.framePx * j.times.length;
      canvas.height = j.framePx;
      const ctx = canvas.getContext("2d", { willReadFrequently: true }); // kept on the CPU: it only gets putImageData
      if (!ctx) {
        queue.shift();
        j.reject(new Error("no 2D canvas"));
        continue;
      }
      j.canvas = canvas;
      j.ctx = ctx;
    }
    const ss = superSample(j.framePx), rpx = j.framePx * ss;
    draw(j.animal, j.mood, poseAt(j.mood, j.times[j.next]), rpx, PICTURE_YAW, j.framePx);
    // readPixels waits for this frame, so the slice's time is real (a canvas copy is queued and stalls later).
    if (j.buf.length !== rpx * rpx * 4) j.buf = new Uint8Array(rpx * rpx * 4);
    gl!.readPixels(0, 0, rpx, rpx, gl!.RGBA, gl!.UNSIGNED_BYTE, j.buf);
    if (gl!.isContextLost()) return; // the lost event pauses us; this frame is drawn again after
    j.ctx.putImageData(new ImageData(shrinkFrame(j.buf, rpx, ss), j.framePx, j.framePx), j.next * j.framePx, 0);
    if (++j.next === j.times.length) {
      queue.shift();
      finish(j);
    }
  } while (queue.length && performance.now() - t0 < SLICE_MS);
  pump();
}

function finish(j: Job) {
  const c = j.canvas!;
  c.toBlob((b) => {
    c.width = c.height = 0; // frees the 2D canvas now the image has it
    if (b) j.resolve(b);
    else j.reject(new Error("could not make the picture"));
  }, "image/png");
}

function dropQueue(e: Error) {
  for (const j of queue.splice(0)) j.reject(e);
}

function enqueue(animal: Animal3DName, mood: Mood3D, framePx: number, times: number[]): Promise<Blob> {
  return new Promise((resolve, reject) => {
    queue.push({ animal, mood, framePx, times, next: 0, canvas: null, ctx: null, buf: new Uint8Array(0), resolve, reject });
    pump();
  });
}

function check(animal: string, mood: string): [Animal3DName, Mood3D] {
  if (!isAnimal3D(animal)) throw new Error(`unknown animal: ${animal}`);
  if (!isMood3D(mood)) throw new Error(`unknown mood: ${mood}`);
  return [animal, mood];
}

/** The mood's clip as one image strip (cached per animal, mood and frame size). framePx is the device px wanted; it is
 *  rounded up to a FRAME_SIZES step (the result says which). Rejects when 3D doesn't work. */
export function bakeStrip(animal: string, mood: string, framePx: number): Promise<Strip> {
  try {
    const [a, m] = check(animal, mood);
    if (!usable()) return Promise.reject(new Error(`3D avatars are unavailable: ${reason}`));
    const px = framePxFor(framePx), key = stripKey(a, m, px);
    let p = strips.get(key);
    if (!p) {
      p = enqueue(a, m, px, frameTimes(m)).then((blob) => ({ url: URL.createObjectURL(blob), blob, frames: CLIPS[m].frames, framePx: px, durationMs: clipMs(m), loop: CLIPS[m].loop }));
      p.catch(() => strips.delete(key));
      strips.set(key, p);
    }
    return p;
  } catch (e) {
    return Promise.reject(e);
  }
}

// ---- Live views: drawn every frame from the shared context into the page's own canvas ----

interface View {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  animal: Animal3DName;
  mood: Mood3D;
  /** When the mood was set (ms), for the done hop and the failed droop; -Infinity: already at rest. */
  since: number;
  px: number;
  onScreen: boolean;
  cur: { yaw: number; pitch: number; roll: number };
  /** When it was last drawn by the frame loop (ms). */
  last: number;
  ro: ResizeObserver | null;
  io: IntersectionObserver | null;
}
const views = new Set<View>();
const ptr = { x: 0, y: 0, on: false };
let raf = 0;
let motionQuery: MediaQueryList | null = null;
const reduced = () => !!motionQuery?.matches;
const dpr = () => Math.min(2, Math.max(1, globalThis.devicePixelRatio || 1));

const onPointer = (e: PointerEvent) => {
  ptr.x = e.clientX;
  ptr.y = e.clientY;
  ptr.on = true;
};
const onLeave = () => {
  ptr.on = false;
};
const onVisible = () => kick();
const onMotion = () => {
  redrawAll();
  kick();
};

function listen(on: boolean) {
  const f = on ? addEventListener : removeEventListener;
  f("pointermove", onPointer as EventListener, { passive: true } as AddEventListenerOptions);
  f("pointerdown", onPointer as EventListener, { passive: true } as AddEventListenerOptions);
  f("blur", onLeave);
  if (on) {
    document.documentElement.addEventListener("pointerleave", onLeave);
    document.addEventListener("visibilitychange", onVisible);
    motionQuery = matchMedia("(prefers-reduced-motion: reduce)");
    motionQuery.addEventListener("change", onMotion);
  } else {
    document.documentElement.removeEventListener("pointerleave", onLeave);
    document.removeEventListener("visibilitychange", onVisible);
    motionQuery?.removeEventListener("change", onMotion);
    motionQuery = null;
  }
}

/** Runs the frame loop only while a live view is on screen, the tab is shown, motion is allowed and 3D works. */
function kick() {
  const want = support === "ok" && !document.hidden && !reduced() && [...views].some((v) => v.onScreen);
  if (want && !raf) {
    raf = requestAnimationFrame(tick);
  } else if (!want && raf) {
    cancelAnimationFrame(raf);
    raf = 0;
  }
}

/** Small live views (the chat's 44 px working row) draw at most about 30 times a second: the motion reads the same
 *  and it halves their cost while the user types. Bigger ones (the editor's preview) draw every frame. */
const SMALL_VIEW_CSS_PX = 64, SMALL_VIEW_GAP_MS = 30;

function tick(now: number) {
  raf = 0;
  for (const v of views) {
    if (!v.onScreen) continue;
    const gap = now - v.last;
    if (v.px / dpr() <= SMALL_VIEW_CSS_PX && gap < SMALL_VIEW_GAP_MS) continue;
    v.last = now;
    drawView(v, now, Math.min(0.1, Math.max(0, gap / 1000)));
  }
  kick();
}

function redrawAll() {
  if (support !== "ok") return;
  const now = performance.now();
  for (const v of views) drawView(v, now, 1);
}

const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v));

function drawView(v: View, now: number, dt: number) {
  if (support !== "ok" || v.px < 8) return;
  const still = reduced();
  const loop = CLIPS[v.mood].loop;
  const t = still ? stillTime(v.mood) : loop ? now / 1000 : Math.min((now - v.since) / 1000, clipMs(v.mood) / 1000);
  const p = poseAt(v.mood, t);
  let dx = 0, dy = 0;
  if (ptr.on && !still) {
    const r = v.canvas.getBoundingClientRect();
    dx = clamp((ptr.x - r.left - r.width / 2) / (innerWidth * 0.5), -1, 1);
    dy = clamp((ptr.y - r.top - r.height / 2) / (innerHeight * 0.5), -1, 1);
  }
  const f = v.mood === "failed" ? 0.3 : 1;
  const tg = { yaw: p.yaw - dx * 0.55 * f, pitch: p.pitch - dy * 0.35 * f, roll: p.roll };
  const k = still ? 1 : 1 - Math.exp(-dt * 7);
  for (const key of ["yaw", "pitch", "roll"] as const) v.cur[key] += (tg[key] - v.cur[key]) * k;
  const ss = superSample(v.px), rpx = Math.min(MAX_RENDER, v.px * ss);
  draw(v.animal, v.mood, { ...p, ...v.cur }, rpx, 0, v.px);
  if (gl!.isContextLost()) return;
  v.ctx.clearRect(0, 0, v.px, v.px);
  copyTo(v.ctx, rpx, 0, 0, v.px);
}

function resize(v: View, cssPx: number) {
  const px = Math.round(cssPx * dpr());
  if (px === v.px || px < 1) return;
  v.px = px;
  v.canvas.width = v.canvas.height = px; // clears it: draw again at once
  drawView(v, performance.now(), 1);
}

/** Draws the animal into `canvas` (sized by the page with CSS) from the shared context. It follows the pointer or a
 *  finger, blinks, and hops when the mood becomes done; it pauses off screen and in hidden tabs, and shows a still
 *  frame under reduce motion. null when 3D doesn't work. */
export function liveView(canvas: HTMLCanvasElement, init: { animal: string; mood: string }): LiveView | null {
  if (!usable()) return null;
  const [animal, mood] = check(init.animal, init.mood);
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  const v: View = { canvas, ctx, animal, mood, since: -Infinity, px: 0, onScreen: true, cur: { yaw: 0, pitch: 0, roll: 0 }, last: 0, ro: null, io: null };
  if (!views.size) listen(true);
  views.add(v);
  const p0 = poseAt(mood, stillTime(mood));
  v.cur = { yaw: p0.yaw, pitch: p0.pitch, roll: p0.roll };
  resize(v, canvas.getBoundingClientRect().width);
  if (typeof ResizeObserver !== "undefined") {
    v.ro = new ResizeObserver((es) => resize(v, es[es.length - 1].contentRect.width));
    v.ro.observe(canvas);
  }
  if (typeof IntersectionObserver !== "undefined") {
    v.io = new IntersectionObserver((es) => {
      v.onScreen = es[es.length - 1].isIntersecting;
      kick();
    });
    v.io.observe(canvas);
  }
  kick();
  return {
    set(next) {
      if (!views.has(v)) return;
      const [a, m] = check(next.animal ?? v.animal, next.mood ?? v.mood);
      if (m !== v.mood) v.since = performance.now();
      v.animal = a;
      v.mood = m;
      drawView(v, performance.now(), 0);
      kick();
    },
    destroy() {
      if (!views.delete(v)) return;
      v.ro?.disconnect();
      v.io?.disconnect();
      if (!views.size) listen(false);
      kick();
    },
  };
}

/** Test hook: loses the shared context as a driver crash would, and gives it back after restoreMs (never if omitted). */
export function simulateContextLoss(restoreMs?: number): boolean {
  const ext = gl?.getExtension("WEBGL_lose_context");
  if (!ext) return false;
  ext.loseContext();
  if (restoreMs !== undefined) setTimeout(() => ext.restoreContext(), restoreMs);
  return true;
}
