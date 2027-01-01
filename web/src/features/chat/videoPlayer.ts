/**
 * The videos on the chat's file cards (Transcript.tsx `fileCards`). A video stops, and leaves full screen, when it is
 * taken off the page, so a chat update must not draw its card anew: `drawAround` changes what stands around the cards
 * that stay. When the whole message is drawn as a new one, its video waits in a corner of the page (`parkVideos`) until
 * the new card takes it over (`takeVideos`).
 */
import { joinsIn, startsPlaying } from "./onePlays";

const CARD = ".file-card.video";
const cardOf = (v: Element) => v.closest<HTMLElement>(CARD);

/** How long a video may be without a card before it ends, as for recordings (audioPlayer.ts). */
const AWAY_MS = 1000;
const parked = new Map<string, { video: HTMLVideoElement; playing: boolean; timer: ReturnType<typeof setTimeout> }>();

/** Puts `v` before `next`, and where the browser can, without a stop in between. */
function move(v: HTMLVideoElement, parent: Element, next: Node | null) {
  const into = parent as Element & { moveBefore?: (el: Node, next: Node | null) => void };
  try {
    if (!into.moveBefore) throw new Error("not in this browser");
    into.moveBefore(v, next);
  } catch {
    parent.insertBefore(v, next);
  }
}

function resume(v: HTMLVideoElement, playing: boolean) {
  if (playing && v.paused) v.play().catch(() => {});
}

const started = (v: HTMLVideoElement) => !v.paused || v.played.length > 0;

/** The message is about to leave the page: its started videos wait for the card that may come in its place. */
export function parkVideos(root: HTMLElement) {
  if (!root.isConnected) return;
  for (const video of root.querySelectorAll<HTMLVideoElement>(`${CARD} video`)) {
    if (!started(video)) continue;
    const stored = cardOf(video)!.dataset.stored!;
    drop(stored);
    let lot = document.querySelector(".video-lot");
    if (!lot) {
      lot = document.createElement("div");
      lot.className = "video-lot";
      document.body.append(lot);
    }
    const playing = !video.paused;
    move(video, lot, null);
    resume(video, playing);
    parked.set(stored, { video, playing, timer: setTimeout(() => drop(stored), AWAY_MS) });
  }
}

/** No card came: the video ends, since nothing could pause it. */
function drop(stored: string) {
  const p = parked.get(stored);
  if (!p) return;
  parked.delete(stored);
  clearTimeout(p.timer);
  p.video.pause();
  p.video.removeAttribute("src"); // lets go of what was loaded
  p.video.load();
  p.video.remove();
}

/** Puts `v` in the place of the video of a new card of the same file, if `root` has one. */
function putIn(root: ParentNode, stored: string, v: HTMLVideoElement, playing: boolean): boolean {
  const fresh = root.querySelector<HTMLVideoElement>(`${CARD}[data-stored="${stored}"] video`);
  if (!fresh) return false;
  move(v, fresh.parentElement!, fresh);
  fresh.remove();
  resume(v, playing);
  return true;
}

/** New cards take over the videos that wait. */
export function takeVideos(root: HTMLElement) {
  for (const [stored, p] of parked) {
    if (!putIn(root, stored, p.video, p.playing)) continue;
    clearTimeout(p.timer);
    parked.delete(stored);
  }
}

/** Shows `html` (made by Transcript.tsx, already cleaned) in `root`; the video cards it still has stay as they are. */
export function drawAround(root: HTMLElement, html: string) {
  const live = [...root.querySelectorAll<HTMLVideoElement>(`${CARD} video`)].filter(started)
    .map((v) => ({ v, stored: cardOf(v)!.dataset.stored!, playing: !v.paused }));
  const next = document.createElement("template");
  next.innerHTML = html;
  patch(root, next.content);
  // The text around it changed shape (say, it is in a list now): over to the new card.
  for (const { v, stored, playing } of live) if (!v.isConnected) putIn(root, stored, v, playing);
  takeVideos(root);
}

/** The first video card in (or at) `n`, by the name its file is stored under. */
function holds(n: Node): string | null {
  if (!(n instanceof Element)) return null;
  return (n.matches(CARD) ? n : n.querySelector(CARD))?.getAttribute("data-stored") ?? null;
}

/** Makes the children of `old` those of `next`. Only the line of elements down to a video card both have is kept. */
function patch(old: Element, next: ParentNode) {
  let at = old.firstChild;
  for (const n of [...next.childNodes]) {
    const stored = holds(n);
    let same = stored ? at : null;
    while (same && (holds(same) !== stored || same.nodeName !== n.nodeName)) same = same.nextSibling;
    if (!same) {
      old.insertBefore(n, at);
      continue;
    }
    while (at !== same) at = removed(at!);
    at = same.nextSibling;
    const [was, now] = [same as Element, n as Element];
    if (was.matches(CARD)) continue;
    for (const a of [...was.attributes]) if (!now.hasAttribute(a.name)) was.removeAttribute(a.name);
    for (const a of [...now.attributes]) if (was.getAttribute(a.name) !== a.value) was.setAttribute(a.name, a.value);
    patch(was, now);
  }
  while (at) at = removed(at);
}

function removed(n: ChildNode): ChildNode | null {
  const after = n.nextSibling;
  n.remove();
  return after;
}

/** An iPhone has full screen only for videos, under its own name. */
type PhoneVideo = HTMLVideoElement & { webkitEnterFullscreen?: () => void };

/** Where the card stood before its video went full screen. */
let stood: { card: HTMLElement; top: number } | null = null;
const remember = (card: HTMLElement) => { if (!document.fullscreenElement) stood = { card, top: card.getBoundingClientRect().top }; };

/** The card's Full screen button: plays the video on the whole screen. */
export function fullScreen(card: HTMLElement) {
  const v = card.querySelector<PhoneVideo>("video");
  if (!v) return;
  remember(card);
  v.focus({ preventScroll: true }); // the arrows are the video's then, not the ticket's
  const phone = () => { try { v.webkitEnterFullscreen?.(); } catch { /* it plays in its card */ } };
  const whole = document.fullscreenEnabled && !!v.requestFullscreen;
  // Nothing of it is loaded yet, which an iPhone asks for: without this it goes full screen by itself as it starts.
  if (!whole && v.webkitEnterFullscreen && !v.readyState) {
    v.playsInline = false;
    v.addEventListener("webkitendfullscreen", () => { v.playsInline = true; }, { once: true });
  }
  v.play().catch(() => {}); // what the browser can't play shows by itself (`cantPlay`)
  if (whole) v.requestFullscreen().catch(phone);
  else if (v.readyState) phone();
}

const SETTLE_MS = 600;
/** Back from full screen: the chat was laid out for another size meanwhile, so the card goes where it stood. */
function goBack() {
  const was = stood;
  stood = null;
  if (!was) return;
  const until = Date.now() + SETTLE_MS;
  let free = false;
  const quit = () => { free = true; };
  for (const e of ["wheel", "touchstart", "pointerdown"]) window.addEventListener(e, quit, { once: true, passive: true });
  const hold = () => {
    if (free || !was.card.isConnected) return;
    let el = was.card.parentElement;
    while (el && !(el.scrollHeight > el.clientHeight && /auto|scroll/.test(getComputedStyle(el).overflowY))) el = el.parentElement;
    const off = was.card.getBoundingClientRect().top - was.top;
    if (el && Math.abs(off) >= 1) el.scrollTop += off;
    if (Date.now() < until) requestAnimationFrame(hold);
  };
  hold();
}

function cantPlay(v: HTMLVideoElement) {
  const card = cardOf(v);
  if (!card || card.classList.contains("bad")) return;
  if (document.fullscreenElement === v) void document.exitFullscreen();
  card.classList.add("bad");
  card.querySelector(".video-note")!.textContent = "Can't play here. Download it.";
}

let watching = false;
/** Hears every video of the page: these events don't bubble, and cards come and go. */
export function watchVideos() {
  if (watching) return;
  watching = true;
  const on = (type: string, hear: (v: HTMLVideoElement, e: Event) => void) => document.addEventListener(type, (e) => {
    const v = e.target;
    if (v instanceof HTMLVideoElement && cardOf(v)) hear(v, e);
  }, true);
  on("play", (v) => startsPlaying(v));
  on("error", cantPlay);
  // Only its sound can be played.
  on("loadedmetadata", (v) => { if (!v.videoWidth) cantPlay(v); });
  for (const e of ["pointerdown", "keydown"]) on(e, (v) => remember(cardOf(v)!));
  document.addEventListener("fullscreenchange", () => { if (!document.fullscreenElement) goBack(); });
  joinsIn((but) => document.querySelectorAll<HTMLVideoElement>(`${CARD} video, .video-lot video`).forEach((v) => { if (v !== but) v.pause(); }));
}
