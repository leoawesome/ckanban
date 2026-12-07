import { TONES, type SoundName } from "./sounds";

/** Web Audio for sounds.ts: one AudioContext per tab, woken by the first click or key. */
let ctx: AudioContext | null = null;
type AudioCtor = new () => AudioContext;
function audioCtor(): AudioCtor | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as { AudioContext?: AudioCtor; webkitAudioContext?: AudioCtor };
  return w.AudioContext ?? w.webkitAudioContext ?? null;
}

/**
 * Lets this tab play later: browsers keep sound off until the first click or key on the page, so the first one creates
 * (or wakes) the audio. Call once when the page starts; returns a function that removes the listeners.
 */
export function unlockAudioOnGesture(): () => void {
  const Ctor = audioCtor();
  if (!Ctor) return () => {};
  const unlock = () => {
    try {
      ctx ??= new Ctor();
      if (ctx.state === "suspended") void ctx.resume().catch(() => {});
    } catch { /* no sound on this browser */ }
    if (ctx?.state === "running") stop();
  };
  const events = ["pointerdown", "keydown", "touchend"] as const;
  const stop = () => events.forEach((e) => window.removeEventListener(e, unlock, true));
  events.forEach((e) => window.addEventListener(e, unlock, true));
  return stop;
}

/** Whether this tab can make a sound right now (the page had its first click and the audio is awake). */
export function canPlay(): boolean {
  return ctx?.state === "running";
}

/**
 * Plays a sound. `fromClick` (the Play button) may create or wake the audio; otherwise a tab whose audio isn't awake
 * yet skips it without a word. Returns whether it played.
 */
export function playSound(name: SoundName, fromClick = false): boolean {
  if (name === "off") return false;
  try {
    if (!ctx && fromClick) {
      const Ctor = audioCtor();
      if (Ctor) ctx = new Ctor();
    }
    if (!ctx) return false;
    if (ctx.state === "suspended" && fromClick) void ctx.resume().catch(() => {});
    else if (ctx.state !== "running") return false;
    const start = ctx.currentTime + 0.02;
    for (const t of TONES[name]) {
      const osc = ctx.createOscillator();
      const amp = ctx.createGain();
      osc.type = t.wave;
      osc.frequency.setValueAtTime(t.freq, start + t.at);
      if (t.to) osc.frequency.exponentialRampToValueAtTime(t.to, start + t.at + t.dur);
      // A quick soft attack, then an even fade, so nothing clicks.
      amp.gain.setValueAtTime(0.0001, start + t.at);
      amp.gain.exponentialRampToValueAtTime(t.gain, start + t.at + 0.012);
      amp.gain.exponentialRampToValueAtTime(0.0001, start + t.at + t.dur);
      osc.connect(amp).connect(ctx.destination);
      osc.start(start + t.at);
      osc.stop(start + t.at + t.dur + 0.05);
    }
    return true;
  } catch {
    return false;
  }
}
