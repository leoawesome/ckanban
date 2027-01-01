// The flat animals (mockup g): each a few bold shapes in a 40x40 box, with eyes that show the mood. AvatarFace.tsx
// draws them on their tile; this file only builds the SVG markup (fixed artwork, no user text goes in it).
// The colours here are the artwork's own, like any drawing: they are not UI colours, so they are not tokens.
import type { AvatarAnimal, AvatarMood, AvatarTile } from "./avatarLook";

const f = (n: number) => Math.round(n * 100) / 100;
/** Mixes a #rrggbb colour toward white (t > 0) or black (t < 0). */
export const tone = (hex: string, t: number): string => {
  const n = parseInt(hex.slice(1), 16), to = t > 0 ? 255 : 0, a = Math.abs(t);
  return "#" + [16, 8, 0].map((s) => Math.round(((n >> s) & 255) * (1 - a) + to * a).toString(16).padStart(2, "0")).join("");
};
/** The shape and its mirror image across the middle (ears, whiskers). */
const mir = (s: string) => s + `<g transform="matrix(-1 0 0 1 40 0)">${s}</g>`;

type Pt = [number, number];

/** The two eyes of any animal, drawn for a mood: P and Q are the eye centres, c the colour, s the size. The classes
 * (blink, look, scan, pulse-self, pop-self) are moved by .av in styles.css. */
export function eyesAt(m: AvatarMood, P: Pt, Q: Pt, c: string, s: number): string {
  if (m === "thinking") {
    const r = f(1.5 * s), d = ([x, y]: Pt) => `<circle cx="${f(x + 0.8)}" cy="${f(y - 1)}" r="${r}" fill="${c}"/>`;
    return `<g class="look"><g class="blink">${d(P)}${d(Q)}</g></g>`;
  }
  if (m === "working") {
    const w = 4 * s, h = 1.6 * s, d = ([x, y]: Pt) => `<rect x="${f(x - w / 2)}" y="${f(y - h / 2)}" width="${f(w)}" height="${f(h)}" rx="${f(h / 2)}" fill="${c}"/>`;
    return `<g class="scan">${d(P)}${d(Q)}</g>`;
  }
  if (m === "waiting") {
    const d = ([x, y]: Pt) => `<circle cx="${x}" cy="${y}" r="${f(2.3 * s)}" fill="${c}"/>`;
    return `<g class="pulse-self">${d(P)}${d(Q)}</g>`;
  }
  if (m === "done") {
    const w = 2.3 * s, a = ([x, y]: Pt) => `M${f(x - w)} ${f(y + 0.8)}q${f(w)} ${f(-2.8 * s)} ${f(2 * w)} 0`;
    return `<path class="pop-self" d="${a(P)}${a(Q)}" stroke="${c}" stroke-width="${f(1.6 * s)}" fill="none" stroke-linecap="round"/>`;
  }
  if (m === "failed") {
    const k = 1.6 * s, x = ([a, b]: Pt) => `M${f(a - k)} ${f(b - k)}l${f(2 * k)} ${f(2 * k)}m0 ${f(-2 * k)}l${f(-2 * k)} ${f(2 * k)}`;
    return `<path d="${x(P)}${x(Q)}" stroke="${c}" stroke-width="${f(1.5 * s)}" fill="none" stroke-linecap="round"/>`;
  }
  const d = ([x, y]: Pt) => `<circle cx="${x}" cy="${y}" r="${f(1.8 * s)}" fill="${c}"/>`;
  return `<g class="blink">${d(P)}${d(Q)}</g>`;
}

export interface Animal {
  /** The name the editor shows ("Fox"). */
  name: string;
  /** Its own tile: picking the animal in the editor also picks this tile. */
  tile: AvatarTile;
  /** The eye centres, their colour and size. */
  eyes: [Pt, Pt];
  ec: string;
  s: number;
  /** The head with the eyes E drawn in place. */
  draw: (E: string) => string;
}

const lionMane = Array.from({ length: 10 }, (_, i) => {
  const a = (i * Math.PI) / 5;
  return `<circle cx="${f(20 + 10.6 * Math.cos(a))}" cy="${f(21 + 10.6 * Math.sin(a))}" r="4.3"/>`;
}).join("");

export const ANIMALS: Record<AvatarAnimal, Animal> = {
  penguin: { name: "Penguin", tile: "sky", eyes: [[16.6, 22.4], [23.4, 22.4]], ec: "#1d1f24", s: 1, draw: (E) => `<circle cx="20" cy="21" r="12.6" fill="#283042"/><path d="M20 31.2c-5.3 0-8.8-3.5-8.8-7.8 0-3.1 2.1-5.8 4.8-5.8 1.7 0 3.1.9 4 2.3.9-1.4 2.3-2.3 4-2.3 2.7 0 4.8 2.7 4.8 5.8 0 4.3-3.5 7.8-8.8 7.8z" fill="#f4f1ea"/>${E}<path d="M18.1 25.4h3.8L20 28.2z" fill="#ff8a1f" stroke="#ff8a1f" stroke-width="1" stroke-linejoin="round"/>` },
  lion: { name: "Lion", tile: "navy", eyes: [[16.8, 20.6], [23.2, 20.6]], ec: "#3a2416", s: 1, draw: (E) => `<g fill="#b4572b">${lionMane}<circle cx="20" cy="21" r="11"/></g><circle cx="20" cy="21.6" r="8.8" fill="#f2b04c"/><ellipse cx="20" cy="25.6" rx="4.4" ry="3.1" fill="#fbe3b0"/>${E}<path d="M18.4 23.6h3.2L20 25.4z" fill="#5a2e1a" stroke="#5a2e1a" stroke-width=".9" stroke-linejoin="round"/>` },
  tiger: { name: "Tiger", tile: "forest", eyes: [[16.2, 20], [23.8, 20]], ec: "#2b1d14", s: 1, draw: (E) => `${mir(`<circle cx="12.4" cy="12.6" r="3.8" fill="#f08a24"/><circle cx="12.4" cy="12.6" r="1.9" fill="#fbe3c4"/>`)}<ellipse cx="20" cy="21.6" rx="11.6" ry="10.6" fill="#f08a24"/><circle cx="16.6" cy="26.2" r="4.4" fill="#fff4e6"/><circle cx="23.4" cy="26.2" r="4.4" fill="#fff4e6"/><g stroke="#2b1d14" stroke-width="1.8" stroke-linecap="round" fill="none"><path d="M20 11.6v3.8M16.6 12.4l.8 3M23.4 12.4l-.8 3"/>${mir(`<path d="M8.8 19.4h3.4M9.2 23.2h2.8"/>`)}</g>${E}<path d="M18.5 23.6h3L20 25.3z" fill="#2b1d14" stroke="#2b1d14" stroke-width=".9" stroke-linejoin="round"/>` },
  fox: { name: "Fox", tile: "cream", eyes: [[15.9, 19.6], [24.1, 19.6]], ec: "#2b1d14", s: 1, draw: (E) => `${mir(`<path d="M9.4 8.4L17.2 14.2 11.2 19.2z" fill="#e8692a" stroke="#e8692a" stroke-width="1.4" stroke-linejoin="round"/><path d="M10.9 11.2l3.9 3.1-3 2.4z" fill="#2b1d14"/>`)}<path d="M8.4 16.2Q20 9.2 31.6 16.2Q28 27.6 20 31.8Q12 27.6 8.4 16.2z" fill="#e8692a"/><path d="M10.96 22.39Q15.2 25.8 20 25.6Q24.8 25.8 29.04 22.39Q25.6 28.86 20 31.8Q14.4 28.86 10.96 22.39z" fill="#fff4ea"/>${E}<circle cx="20" cy="30" r="1.6" fill="#2b1d14"/>` },
  panda: { name: "Panda", tile: "forest", eyes: [[15.8, 20.8], [24.2, 20.8]], ec: "#ffffff", s: 0.95, draw: (E) => `<circle cx="11.4" cy="12.4" r="4.4" fill="#1d1f24"/><circle cx="28.6" cy="12.4" r="4.4" fill="#1d1f24"/><circle cx="20" cy="21.6" r="11.6" fill="#f6f4ef"/><ellipse cx="15.6" cy="21" rx="3.7" ry="4.6" transform="rotate(32 15.6 21)" fill="#1d1f24"/><ellipse cx="24.4" cy="21" rx="3.7" ry="4.6" transform="rotate(-32 24.4 21)" fill="#1d1f24"/>${E}<ellipse cx="20" cy="26" rx="1.9" ry="1.3" fill="#1d1f24"/>` },
  owl: { name: "Owl", tile: "violet", eyes: [[15.4, 21], [24.6, 21]], ec: "#2b1d14", s: 1.15, draw: (E) => `${mir(`<path d="M9.2 10.6L16.4 15.2 11 18.8z" fill="#a8743f" stroke="#a8743f" stroke-width="1.4" stroke-linejoin="round"/>`)}<circle cx="20" cy="22" r="11.6" fill="#a8743f"/><circle cx="15.4" cy="21" r="5.2" fill="#fff8ea"/><circle cx="24.6" cy="21" r="5.2" fill="#fff8ea"/>${E}<path d="M18.8 25.2L20 28.2 21.2 25.2z" fill="#ff8a1f" stroke="#ff8a1f" stroke-width="1" stroke-linejoin="round"/>` },
  cat: { name: "Cat", tile: "teal", eyes: [[15.8, 20.8], [24.2, 20.8]], ec: "#e4ff52", s: 1, draw: (E) => `${mir(`<path d="M9.4 8.8L16.6 13.8 10.8 19z" fill="#4a4f5c" stroke="#4a4f5c" stroke-width="1.4" stroke-linejoin="round"/><path d="M10.9 11.4L14.3 13.8 11.6 16.3z" fill="#f2a0b0"/>`)}<ellipse cx="20" cy="22" rx="11.6" ry="10.2" fill="#4a4f5c"/>${E}<path d="M18.6 25.4h2.8L20 27z" fill="#f28fa0" stroke="#f28fa0" stroke-width=".9" stroke-linejoin="round"/><g stroke="#9aa0aa" stroke-width=".8" stroke-linecap="round">${mir(`<path d="M9.2 25.4l5 .4M9.6 28l4.6-.8"/>`)}</g>` },
  bear: { name: "Bear", tile: "sky", eyes: [[15.8, 19.8], [24.2, 19.8]], ec: "#2b1d14", s: 1, draw: (E) => `${mir(`<circle cx="11.8" cy="12.6" r="4.2" fill="#8a5a36"/><circle cx="11.8" cy="12.6" r="2.1" fill="#c48a5a"/>`)}<circle cx="20" cy="21.8" r="11.4" fill="#8a5a36"/><ellipse cx="20" cy="25.8" rx="5.2" ry="4" fill="#d9b08a"/>${E}<ellipse cx="20" cy="24.2" rx="2.1" ry="1.5" fill="#2b1d14"/>` },
  rabbit: { name: "Rabbit", tile: "coral", eyes: [[16.2, 22.4], [23.8, 22.4]], ec: "#2b1d14", s: 1, draw: (E) => `${mir(`<g transform="rotate(-12 15 12)"><rect x="12.4" y="2.6" width="5.2" height="14" rx="2.6" fill="#f4f1ea"/><rect x="13.9" y="4.6" width="2.2" height="9.4" rx="1.1" fill="#f6b3c0"/></g>`)}<circle cx="20" cy="23.4" r="10.6" fill="#f4f1ea"/>${E}<path d="M18.7 25.9h2.6L20 27.4z" fill="#f28fa0" stroke="#f28fa0" stroke-width=".9" stroke-linejoin="round"/>` },
  koala: { name: "Koala", tile: "forest", eyes: [[15.2, 20.4], [24.8, 20.4]], ec: "#2b2f36", s: 1, draw: (E) => `${mir(`<circle cx="10.4" cy="15" r="5.6" fill="#8e9aa6"/><circle cx="10.4" cy="15" r="3.1" fill="#d6dde4"/>`)}<circle cx="20" cy="22.2" r="10.8" fill="#8e9aa6"/>${E}<ellipse cx="20" cy="24.8" rx="2.7" ry="3.6" fill="#2b2f36"/>` },
  frog: { name: "Frog", tile: "navy", eyes: [[13.8, 13.8], [26.2, 13.8]], ec: "#1d1f24", s: 0.95, draw: (E) => `<circle cx="13.8" cy="13.8" r="5" fill="#5bbf5a"/><circle cx="26.2" cy="13.8" r="5" fill="#5bbf5a"/><ellipse cx="20" cy="23.4" rx="12.2" ry="9.4" fill="#5bbf5a"/><circle cx="13.8" cy="13.8" r="3.3" fill="#ffffff"/><circle cx="26.2" cy="13.8" r="3.3" fill="#ffffff"/>${E}<path d="M14.2 26.2q5.8 3.8 11.6 0" stroke="#2c7a35" stroke-width="1.6" fill="none" stroke-linecap="round"/>` },
  monkey: { name: "Monkey", tile: "mint", eyes: [[16.6, 18.5], [23.4, 18.5]], ec: "#2b1a12", s: 1, draw: (E) =>
    `${mir('<circle cx="8.6" cy="20" r="4.3" fill="#6f4128"/><circle cx="8.6" cy="20" r="2.6" fill="#f3c79c"/>')}<circle cx="20" cy="20" r="11.4" fill="#6f4128"/><path d="M17 10L21 5L23 10Z" fill="#6f4128"/>${mir('<circle cx="16.6" cy="18.5" r="4.7" fill="#f3c79c"/>')}<ellipse cx="20" cy="24.5" rx="7" ry="4.5" fill="#f3c79c"/>${E}<ellipse cx="20" cy="22.8" rx="1.5" ry="0.9" fill="#4a2a1a"/>` },
  cockatoo: { name: "Cockatoo", tile: "violet", eyes: [[15.2, 19], [24.8, 19]], ec: "#1d1f24", s: 1, draw: (E) =>
    `<ellipse cx="20" cy="10" rx="1.8" ry="5.6" fill="#ffc928"/>${mir('<ellipse cx="16.6" cy="11" rx="1.7" ry="5" transform="rotate(-26 16.6 11)" fill="#ffc928"/>')}<circle cx="20" cy="21.6" r="11.4" fill="#f8f5ee"/>${mir('<ellipse cx="13.6" cy="23.4" rx="2.4" ry="1.8" fill="#ffb9a0"/>')}${E}<path d="M17 22a3 3 0 0 1 6 0q0 3-3 5q-3-2-3-5" fill="#454b59"/>` },
  beaver: { name: "Beaver", tile: "teal", eyes: [[15.5, 17.5], [24.5, 17.5]], ec: "#2b1d14", s: 1, draw: (E) =>
    `${mir('<circle cx="11" cy="11.5" r="2.9" fill="#7c3f1d"/>')}<ellipse cx="20" cy="20.4" rx="12.4" ry="11.5" fill="#a35a2c"/>${mir('<rect x="17" y="25" width="2.7" height="5.6" rx="1" fill="#ffffff"/><ellipse cx="16.4" cy="23.4" rx="4.9" ry="3.7" fill="#eac196"/>')}${E}<ellipse cx="20" cy="20.4" rx="2.8" ry="1.9" fill="#2b1d14"/>` },
  elephant: { name: "Elephant", tile: "coral", eyes: [[15.3, 18], [24.7, 18]], ec: "#20283a", s: 1, draw: (E) =>
    `${mir('<ellipse cx="8.8" cy="19" rx="5.8" ry="8.2" fill="#86a3cf"/><ellipse cx="8.8" cy="19" rx="3.8" ry="5.7" fill="#f4b6c2"/>')}<circle cx="20" cy="19" r="10" fill="#86a3cf"/>${mir('<path d="M14 24L17 24L15 30Z" fill="#fffaf0"/>')}${E}<path d="M17 22L17.6 31a2.4 2.4 0 0 0 4.8 0L23 22" fill="#86a3cf" stroke="#688ab8" stroke-width="0.8"/>` },
  dog: { name: "Dog", tile: "sand", eyes: [[16.2, 19.6], [23.8, 19.6]], ec: "#2b1d14", s: 1, draw: (E) => `<ellipse cx="20" cy="21.4" rx="10.4" ry="10.8" fill="#d9a066"/>${mir(`<path d="M10.6 11.8C6.6 12.6 6 17.2 6.6 21.4c.5 3.4 2.2 5.2 3.6 5.4 1.6-1.4 2.6-5 2.8-8.6.2-3.4-.4-5.6-2.4-6.4z" fill="#5a3b26"/>`)}<ellipse cx="20" cy="26" rx="4.8" ry="3.8" fill="#f4e2c8"/>${E}<ellipse cx="20" cy="24.3" rx="2.3" ry="1.6" fill="#2b1d14"/>` },
};

/** The animal's head with its eyes for the mood, as SVG markup in the 40x40 box (no tile, ring or badge). */
export function animalMarkup(kind: AvatarAnimal, mood: AvatarMood): string {
  const A = ANIMALS[kind];
  return A.draw(eyesAt(mood, A.eyes[0], A.eyes[1], A.ec, A.s));
}

/** The tile colours: a mid colour each, drawn as a gradient (tileOf). */
const TILE_HEX: Record<Exclude<AvatarTile, "black" | "white" | "cream">, string> = {
  sky: "#7fb8e0", navy: "#22304d", teal: "#0e7c86", forest: "#2f6b46", mint: "#a8dcc4", sand: "#e7d3ad", coral: "#e46f5c", violet: "#5a46a8",
};

/** The tile's gradient, top left (a) to bottom right (b); white also has an edge so it shows on a white page. Cream's
 * edge changes with the theme, so it comes from styles.css (.av-edge-cream, AvatarFrame.tsx) instead. */
export function tileOf(k: AvatarTile): { a: string; b: string; edge?: string } {
  if (k === "black") return { a: "#2b2926", b: "#060606" };
  if (k === "cream") return { a: "#fbf1e3", b: "#f1dcc0" };
  if (k === "white") return { a: "#ffffff", b: "#ebe8e1", edge: "#d6d2c8" };
  const c = TILE_HEX[k];
  return { a: tone(c, 0.1), b: tone(c, -0.25) };
}

/** "Navy": a tile's name as the editor shows it (and screen readers read it). */
export const tileLabel = (k: AvatarTile): string => k[0].toUpperCase() + k.slice(1);
