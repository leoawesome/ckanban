# avatar/three

The 3D animal avatars: 12 animals made of a few rounded shapes, drawn by one WebGL fragment shader (a ray marcher, no
model files, no 3D library) under soft studio light, eyes painted on the face. `../face3d.ts` loads it with a dynamic
`import("./three/avatar3d")` on first use, so it stays out of the main bundle (about 24 KB minified, 9.6 KB gzipped,
of which the shader text is 7 KB).

- `animals3d.ts`: the animals as parts (data). Follows the flat drawings of mockup g; 1 head unit is about 12 of its units.
- `clips.ts`: the mood clips (frames, fps, loop), the still moment and the frame sizes; tiny, so the page imports it
  at start. `motion.ts`: re-exports it, and `poseAt` (one motion model for strips and the live view),
  frame sizes and cache keys.
- `pack.ts`: parts to the shader's uniform arrays. `shader.ts`: the shaders; very dark fur (penguin, cat) gets a
  tighter, stronger back light so its outline stays crisp on the tile at 20 px, and each animal's `rim` colour is kept
  away from its tile colour for the same reason. `pixels.ts`: shrinking a read-back frame.
- `avatar3d.ts`: the engine (the only file that touches the DOM or WebGL).
- `version.ts`: `ART_VERSION`, the key pictures kept across reloads are stored under. `version.test.ts` checks it is the
  fingerprint of the artwork files, so changing how an animal looks or moves fails the tests until it is updated.

## API (`avatar3d.ts`)

- `start(): boolean` makes the one shared WebGL context on first use (never one per avatar) and draws a test picture;
  true when 3D works. Cheap to call again.
- `status(): { support, reason }` and `onSupport(fn)`: `ok`; `lost` (context lost, may come back within 3 s; keep
  showing pictures you have; new work waits); `off` (WebGL missing, turned off or software only); `failed` (shader or
  test picture failed, or a lost context did not come back). On `off` or `failed`, show the flat animals: pending
  bakes reject and `liveView` returns null.
- `bakeStrip(animal, mood, framePx): Promise<{ url, blob, frames, framePx, durationMs, loop }>`: the mood's clip as one
  image, frames side by side (a `blob:` PNG URL, and the PNG itself to keep). `framePx` is device px (CSS size × devicePixelRatio); it is rounded
  up to a `FRAME_SIZES` step. Cached per animal, mood and size; calls for the same strip share one promise.
- `liveView(canvas, { animal, mood }): { set(next), destroy() } | null`: draws into the page's canvas (a 2D canvas,
  copied from the shared context) every frame. Sized by CSS; it follows the canvas size.
- `simulateContextLoss(restoreMs?)`: test hook.

The app plays a strip as an image `frames × 100%` wide moved by a transform with `steps()` (`../face3dPlan.ts`
`stripStyle`, `av3-run` in styles.css), which the browser runs off the main thread; its resting transform is the still
frame (reduce motion). Pictures are transparent with a soft shadow, so the page draws the round tile under them.

## Clips

| mood | frames | fps | length | plays | motion |
|---|---|---|---|---|---|
| idle | 32 | 8 | 4 s | loop | breathes, looks around, one blink |
| thinking | 24 | 8 | 3 s | loop | looks up and aside, sways, one blink |
| working | 12 | 12 | 1 s | loop | bobs twice, eyes scan |
| waiting | 20 | 8 | 2.5 s | loop | tilts and back, eyes swell |
| done | 12 | 15 | 0.8 s | once | one hop, chin up, rests |
| failed | 10 | 12.5 | 0.8 s | once | droops and stays down |

Memory per strip is frames × framePx² × 4 bytes once decoded (idle at 40 px: 200 KB; at 128 px: 2 MB); the PNG is
about a quarter of that.

## How it stays light

- Baking runs one job at a time as background tasks (`scheduler.postTask`, else `setTimeout`) in slices of about 6 ms. Each frame is
  read back with `readPixels`, which waits for that frame, so a slice's time is real; a canvas copy would queue every
  frame on the GPU and stall the page later. Small frames are drawn 2 or 3 times bigger and shrunk with a box filter. A job makes its 2D canvas
  when it starts drawing (not when queued) and frees it once the PNG is made.
- The live view runs one `requestAnimationFrame` loop for all live views, only while one is on screen (an
  IntersectionObserver per canvas), the tab is shown and motion is allowed; under reduce motion it draws the still
  pose once per change. Pointer listeners exist only while a live view does.
- Software-only WebGL (SwiftShader, llvmpipe) counts as `off`: it takes seconds to build the shader.

Components are PascalCase `.tsx`, the rest camelCase. Unit tests sit next to their source (`*.test.ts`) and cover the
pure files only.
