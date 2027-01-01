/**
 * Plays the recordings on the chat's file cards (Transcript.tsx `fileCards`). The sound lives here, outside the page:
 * a chat update draws its cards anew, and `paintAudio` then shows on them what is playing. One plays at a time.
 */
import { formatTime } from "../../lib/attachText";
import { joinsIn, startsPlaying } from "./onePlays";

type Recording = { sound: HTMLAudioElement; bad: boolean };

/** Every recording that was played while its card shows, by the name it is stored under. */
const played = new Map<string, Recording>();
joinsIn((but) => { for (const r of played.values()) if (r.sound !== but) r.sound.pause(); });

/** How long a card may be away (a chat redraws, a sent message takes its place in the list) before its sound ends. */
const AWAY_MS = 1000;

const cardsOf = (root: ParentNode, stored: string) => root.querySelectorAll<HTMLElement>(`.file-card.audio[data-stored="${stored}"]`);

function paint(stored: string, root: ParentNode = document) {
  const r = played.get(stored);
  if (!r) return;
  const playing = !r.bad && !r.sound.paused;
  const { currentTime: at, duration } = r.sound;
  const known = Number.isFinite(duration);
  cardsOf(root, stored).forEach((card) => {
    const name = card.dataset.name!;
    const button = card.querySelector<HTMLElement>(".audio-play")!;
    button.classList.toggle("on", playing);
    button.setAttribute("aria-label", `${playing ? "Pause" : "Play"} ${name}`);
    card.querySelector<HTMLElement>(".file-size")!.hidden = r.bad;
    const note = card.querySelector(".audio-note")!;
    const words = r.bad ? "Can't play here. Download it." : "";
    if (note.textContent !== words) note.textContent = words;
    card.querySelector<HTMLElement>(".audio-seek")!.hidden = r.bad;
    const slider = card.querySelector<HTMLInputElement>(".audio-seek input")!;
    slider.disabled = !known;
    slider.max = String(known ? Math.max(1, Math.floor(duration)) : 1);
    slider.value = String(known ? Math.floor(at) : 0);
    slider.setAttribute("aria-valuetext", known ? `${formatTime(at)} of ${formatTime(duration)}` : formatTime(at));
    card.querySelector(".audio-time")!.textContent = known ? `${formatTime(at)} / ${formatTime(duration)}` : formatTime(at);
  });
}

function drop(stored: string) {
  const r = played.get(stored);
  if (!r) return;
  played.delete(stored);
  r.sound.pause();
  r.sound.removeAttribute("src"); // lets go of what was loaded
  r.sound.load();
}

/** The card's round button: plays, or pauses what plays. Nothing is loaded before the first press. */
export function toggleAudio(stored: string) {
  if (played.get(stored)?.bad) drop(stored); // try once more
  let r = played.get(stored);
  if (!r) {
    const rec: Recording = r = { sound: new Audio(`/api/attachments/${stored}`), bad: false };
    played.set(stored, rec);
    const show = () => { if (played.get(stored) === rec) paint(stored); };
    for (const e of ["play", "pause", "timeupdate", "seeking", "durationchange"]) rec.sound.addEventListener(e, show);
    rec.sound.addEventListener("play", () => startsPlaying(rec.sound));
    rec.sound.addEventListener("ended", () => { rec.sound.currentTime = 0; show(); });
    rec.sound.addEventListener("error", () => { rec.bad = true; show(); });
  }
  if (!r.sound.paused) return r.sound.pause();
  // A refusal shows by itself: "error" for a type the browser can't play, "pause" for the rest.
  r.sound.play().catch(() => paint(stored));
  paint(stored);
}

/** The slider: go to this second. */
export function seekAudio(stored: string, second: number) {
  const r = played.get(stored);
  if (!r || r.bad) return;
  r.sound.currentTime = second;
  paint(stored);
}

/** Cards that were just drawn show their recording as it stands. */
export function paintAudio(root: HTMLElement | null) {
  if (root) for (const stored of played.keys()) paint(stored, root);
}

/** After cards left the page: a recording no card shows any more stops, since nothing could pause it. */
export function audioLeft() {
  if (played.size) setTimeout(() => { for (const stored of [...played.keys()]) if (!cardsOf(document, stored).length) drop(stored); }, AWAY_MS);
}
