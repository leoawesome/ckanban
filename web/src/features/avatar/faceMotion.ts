// 8 and 12 fps strips both land on this document clock. Sample the entire
// effect, so each segment of typing-bob keeps its own CSS easing.
const WORK_FPS = 24;
function sampleWork(effect: KeyframeEffect) {
  const { duration, delay, easing } = effect.getTiming();
  if (typeof duration !== "number" || easing?.startsWith("steps(")) return;
  const steps = Math.round(duration * WORK_FPS / 1000);
  const cycle = steps * 1000 / WORK_FPS;
  if (delay) {
    // Move the dots' 150/300 ms delays into their initial rest. A CSS delay
    // would shift every step off the grid. The final 40% is already at rest.
    const frames = effect.getKeyframes();
    effect.setKeyframes([frames[0], ...frames.map(frame => ({
      ...frame, offset: Math.min(1, Number(frame.offset) + delay / cycle),
    }))]);
  }
  effect.updateTiming({ duration: cycle, delay: 0, easing: `steps(${steps})` });
}

/** Align once when Chrome supplies a start, and again after a CSS pause. */
export function watchFaceMotion(el: Element, name: "av3-run" | "spin" | "typing-bob", fps = WORK_FPS) {
  const align = () => {
    for (const animation of el.getAnimations?.({ subtree: el.matches(".ringing") }) ?? []) {
      if ((animation as CSSAnimation).animationName !== name) continue;
      const effect = animation.effect as KeyframeEffect;
      if (name !== "av3-run") {
        if (effect.target !== el) continue;
        sampleWork(effect);
      }
      void animation.ready.then(() => {
        const start = animation.startTime;
        if (typeof start !== "number" || animation.playState !== "running" || !el.isConnected) return;
        const snapped = Math.floor(start * fps / 1000 + 1e-6) * 1000 / fps;
        if (Math.abs(start - snapped) > 0.001) animation.startTime = snapped;
      }, () => {}); // Removed or switched to reduced motion before it started.
    }
  };
  const resume = new MutationObserver(align);
  const still = { attributeFilter: ["data-still"] };
  const face = el.closest(".av3") ?? el.closest(".dk-face")?.querySelector(".av3");
  if (face) resume.observe(face, still);
  const parent = el.closest(".card, .turn-av");
  if (parent) resume.observe(parent, still);
  if (el.closest(".board")) resume.observe(document.documentElement, { attributeFilter: ["class"] });
  el.addEventListener("animationstart", align);
  align();
  return () => {
    resume.disconnect();
    el.removeEventListener("animationstart", align);
  };
}
