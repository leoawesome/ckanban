// The animal's pose for a state, as SVG markup in the 40x40 box (no tile, mark or badge): by @designer-character,
// poses.js of the desk design. From POSE_FROM px up it types at a laptop, sleeps on its side, puts a hand up or wears
// headphones; below that it is the plain animal with open or closed eyes. Fixed artwork: no user text goes in it, and
// its colours are the drawing's own, so they are not tokens.
import { ANIMALS, animalMarkup } from "../avatar/animals";
import type { AvatarAnimal } from "../avatar/avatarLook";
import { POSE_FROM, type DeskState } from "./desk";

const f = (n: number) => Math.round(n * 100) / 100;
const head = (art: string) => `<g class="head">${art}</g>`;
const open = (animal: AvatarAnimal) => head(animalMarkup(animal, "idle"));

/** The head with its eyes closed (resting). */
export function eyesClosed(animal: AvatarAnimal): string {
  const a = ANIMALS[animal], w = 2.15 * a.s;
  const arcs = a.eyes.map(([x, y]) => `M${f(x - w)} ${f(y - 0.4)}q${f(w)} ${f(2.6 * a.s)} ${f(2 * w)} 0`).join("");
  return head(a.draw(`<path class="dk-shut" d="${arcs}" stroke="${a.ec}" stroke-width="${f(1.5 * a.s)}" fill="none" stroke-linecap="round"/>`));
}

export const FUR: Record<AvatarAnimal, string> = {
  penguin: "#283042", lion: "#f2b04c", tiger: "#f08a24", fox: "#e8692a", panda: "#1d1f24", owl: "#a8743f",
  cat: "#4a4f5c", bear: "#8a5a36", rabbit: "#f4f1ea", koala: "#8e9aa6", frog: "#5bbf5a", dog: "#d9a066",
  monkey: "#6f4128", cockatoo: "#f8f5ee", beaver: "#a35a2c", elephant: "#86a3cf",
};
/** Dark fur gets a light palm. */
const DARK_FUR: readonly AvatarAnimal[] = ["penguin", "panda", "cat", "bear", "owl", "monkey", "beaver"];

function working(animal: AvatarAnimal): string {
  // Lift the fox's long muzzle over the screen; keep both of the rabbit's ears inside the tile.
  const lift = animal === "rabbit" ? 2.4 : animal === "fox" ? 4.6 : 3.6;
  return `<g transform="translate(20 ${f(20 - lift)}) scale(.93) translate(-20 -20)">${open(animal)}</g>
<g class="dk-laptop" stroke-linejoin="round" stroke-linecap="round"><path d="M11 28.25H29L28 36H12Z" fill="#617697" stroke="#29384e" stroke-width="1.35"/><path d="M12 29H28" stroke="#a4bad6" stroke-width=".8"/><circle cx="20" cy="32.2" r="1.55" fill="#edf5ff"/><path d="M10.5 36.2H29.5" stroke="#29384e" stroke-width="2"/></g>`;
}

function handUp(animal: AvatarAnimal): string {
  const fur = FUR[animal], ink = DARK_FUR.includes(animal) ? "#fff0de" : "#472b23";
  const paw = "M24 32Q29 29 28 21Q26 19 26.8 16.5Q27.4 15 29.1 15Q29 12 31.4 11.8Q33.4 11.5 34.2 13.5Q37 13 37.3 16Q38.1 19 35.4 22Q35 32 28 35Z";
  return `<g transform="translate(17 20.5) rotate(-7) scale(.91) translate(-20 -20)">${open(animal)}</g>
<g class="dk-hand" stroke-linejoin="round" stroke-linecap="round"><path d="${paw}" fill="${fur}" stroke="#fffaf1" stroke-width="2.8"/><path d="${paw}" fill="${fur}" stroke="#382820" stroke-width="1.15"/><path d="M29.2 15l.3 1.8m4.7-3.2-.1 2.3" stroke="${ink}" stroke-width="1.15"/><ellipse cx="32" cy="20" rx="2.2" ry="1.85" fill="${ink}"/></g>`;
}

function headphones(animal: AvatarAnimal): string {
  // The arch goes behind the ears, the pads in front; a pale outer stroke keeps the band clear of navy and black tiles.
  const arch = "M6.3 21V18a13.7 13.7 0 0 1 27.4 0v3", pads = "M6.3 18.5V24M33.7 18.5V24", mic = "M33.7 23Q33.7 32 24 32";
  return `<g fill="none" stroke-linecap="round"><path d="${arch}" stroke="#dcd6ff" stroke-width="3.6"/><path d="${arch}" stroke="#2b2946" stroke-width="2.35"/></g>${open(animal)}
<g class="dk-phones" fill="none" stroke-linecap="round"><path d="${mic}" stroke="#dfdbff" stroke-width="3"/><path d="${mic}" stroke="#2b2946" stroke-width="1.8"/><path d="M23.5 32h2" stroke="#2b2946" stroke-width="4.1"/><path d="${pads}" stroke="#2b2946" stroke-width="7.5"/><path d="${pads}" stroke="#b5a6ff" stroke-width="4.6"/></g>`;
}

/** The animal for a state at a size (px). */
export function poseMarkup(animal: AvatarAnimal, state: DeskState, size: number): string {
  if (state === "done") return head(animalMarkup(animal, "done"));
  if (size < POSE_FROM) return state === "resting" || state === "choose" ? eyesClosed(animal) : open(animal);
  switch (state) {
    case "working": return working(animal);
    case "resting": return `<g transform="translate(19 23.5) rotate(-14) scale(.96) translate(-20 -20)">${eyesClosed(animal)}</g>`;
    case "needs": case "choose": return handUp(animal);
    case "meeting": return headphones(animal);
    default: return open(animal);
  }
}
