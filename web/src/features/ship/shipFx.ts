// The board's side of a shipping moment (DOM only; the decisions are in shipEvents.ts). A card that leaves for Done
// is gone from its column by the time the moment plays, so the board copies it as it unmounts (`markLeaving` where the
// page learns of the move: App's live updates and useCardMoves; `snapLeaving` from the card's cleanup), and ShipMoment.tsx plays the copy: a
// "Shipped" stamp, a small burst, then it shrinks and flies into the Done count. Motion only with motion allowed.

import { reducedMotion } from "../../lib/motion";

type Snap = { el: HTMLElement; rect: DOMRect; at: number };
/** A copy older than this isn't played (the moment comes a few ms after the copy; this only clears leftovers). */
const SNAP_MS = 1500;
const leaving = new Set<string>();
const snaps = new Map<string, Snap>();

/** These cards are about to move into Done: copy them as they leave (called before the board redraws). */
export function markLeaving(ids: Iterable<string>) {
  for (const id of ids) leaving.add(id);
}

/** A card unmounts: if it is on its way to Done, keep a copy of it and where it was on screen. */
export function snapLeaving(id: string, wrap: HTMLElement | null) {
  if (!leaving.delete(id)) return;
  const card = wrap?.querySelector<HTMLElement>(":scope > .card");
  if (!card) return;
  const now = Date.now();
  for (const [k, s] of snaps) if (now - s.at > SNAP_MS) snaps.delete(k);
  snaps.set(id, { el: card.cloneNode(true) as HTMLElement, rect: card.getBoundingClientRect(), at: now });
}

/** The copy of a card that just left for Done, if it was on screen (a card scrolled away or in another phone column has none). */
export function takeSnap(id: string): Snap | null {
  const s = snaps.get(id);
  snaps.delete(id);
  leaving.delete(id);
  if (!s || Date.now() - s.at > SNAP_MS) return null;
  const { rect: r } = s;
  const seen = r.width > 0 && r.height > 0 && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;
  return seen ? s : null;
}

/** A motion token in ms (styles.css :root), for Web Animations, which can't read var(). */
export function tokenMs(name: string, fallback: number): number {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  const n = parseFloat(v);
  return Number.isFinite(n) ? (v.endsWith("ms") ? n : v.endsWith("s") ? n * 1000 : n) : fallback;
}

/**
 * How long a card's shipping moment plays from where it was (the stamp, then the fly; with reduced motion the still
 * copy's hold and fade), as playCard below times it. Need me waits this long before it folds to its calm row.
 */
export function shipLeaveMs(): number {
  const hold = tokenMs("--dur-ship-hold", 560);
  return reducedMotion() ? hold + 600 + tokenMs("--dur-base", 180) : hold + tokenMs("--dur-ship-fly", 480);
}

/** Where Done is on screen: the phone's Done tab, else the Done column's count (its strip while folded). */
export function doneTarget(): { fly: HTMLElement | null; count: HTMLElement | null } {
  const tab = document.querySelector<HTMLElement>('.col-jump .col-tab[data-col="done"]');
  if (tab && tab.offsetParent) return { fly: tab, count: tab.querySelector<HTMLElement>(".col-tab-count") };
  const count = document.querySelector<HTMLElement>(".board .col-done [data-ship-count]");
  return { fly: count, count };
}

/** The Done count grows a touch and back: once per moment. */
export function bump(el: HTMLElement | null) {
  if (!el || reducedMotion() || typeof el.animate !== "function") return;
  el.animate([{ transform: "scale(1)" }, { transform: "scale(1.2)" }, { transform: "scale(1)" }], { duration: tokenMs("--dur-slow", 240), easing: "ease-out" });
}

function fxLayer(): HTMLElement {
  let layer = document.getElementById("ship-fx");
  if (!layer) {
    layer = document.createElement("div");
    layer.id = "ship-fx";
    layer.setAttribute("aria-hidden", "true");
    document.body.appendChild(layer);
  }
  return layer;
}

const SPARK_COLOURS = ["--ok", "--accent", "--info", "--star", "--agent-build"];

/** A small burst of sparks from a point (screen px). `power` 1 for a card, a bit more for the banner. */
export function burst(x: number, y: number, n: number, power = 1) {
  if (reducedMotion() || typeof document.body.animate !== "function") return;
  const layer = fxLayer();
  const dur = tokenMs("--dur-ship-burst", 900);
  for (let k = 0; k < n; k++) {
    const p = document.createElement("i");
    p.className = "ship-spark";
    p.style.left = `${x}px`;
    p.style.top = `${y}px`;
    p.style.background = `var(${SPARK_COLOURS[k % SPARK_COLOURS.length]})`;
    layer.appendChild(p);
    const a = Math.random() * Math.PI * 2;
    const d = (28 + Math.random() * 44) * power;
    const dx = Math.cos(a) * d;
    const dy = Math.sin(a) * d - 18 * power;
    const r = Math.random() * 360 - 180;
    const anim = p.animate([
      { transform: "translate(-50%, -50%)", opacity: 1 },
      { transform: `translate(calc(${dx}px - 50%), calc(${dy}px - 50%)) rotate(${r / 2}deg)`, opacity: 1, offset: 0.55 },
      { transform: `translate(calc(${dx * 1.1}px - 50%), calc(${dy + 30 * power}px - 50%)) rotate(${r}deg)`, opacity: 0 },
    ], { duration: dur * (0.85 + Math.random() * 0.3), easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" });
    const end = () => p.remove();
    anim.onfinish = end;
    anim.oncancel = end;
  }
}

/** A "Shipped", "Landed" or "Done" (a stopped ticket) stamp: a check icon and the word, in the board's line icon style. */
function stampEl(word: string): HTMLElement {
  const s = document.createElement("span");
  s.className = "ship-stamp";
  s.innerHTML = '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 8.5l3 3 6-7"/></svg>';
  s.append(word);
  return s;
}

/**
 * Plays one card's moment over its copy: the stamp and a burst, then it shrinks and flies into Done. `onArrive` runs
 * when it is there (the count bumps then). Reduced motion: the copy and stamp fade in where the card was, then fade out.
 */
export function playCard(snap: Snap, word: "Shipped" | "Landed" | "Done", onArrive: () => void) {
  const { el, rect } = snap;
  const ghost = el;
  ghost.classList.add("ship-ghost");
  ghost.removeAttribute("id");
  Object.assign(ghost.style, { left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px`, height: `${rect.height}px`, visibility: "" });
  ghost.appendChild(stampEl(word));
  fxLayer().appendChild(ghost);
  const still = reducedMotion() || typeof ghost.animate !== "function";
  const hold = tokenMs("--dur-ship-hold", 560);
  if (still) {
    const fade = tokenMs("--dur-base", 180);
    ghost.animate?.([{ opacity: 0 }, { opacity: 1 }], { duration: fade, easing: "ease-out" });
    setTimeout(() => {
      const out = ghost.animate?.([{ opacity: 1 }, { opacity: 0 }], { duration: fade, easing: "ease-in", fill: "forwards" });
      if (out) out.onfinish = () => ghost.remove(); else ghost.remove();
      onArrive();
    }, hold + 600);
    return;
  }
  burst(rect.left + rect.width / 2, rect.top + rect.height / 2, 12);
  setTimeout(() => {
    const { fly } = doneTarget();
    const to = fly?.getBoundingClientRect();
    const dx = to ? to.left + to.width / 2 - (rect.left + rect.width / 2) : 0;
    const dy = to ? to.top + Math.min(to.height, 48) / 2 - (rect.top + rect.height / 2) : 0;
    const a = ghost.animate(
      [{ transform: "none", opacity: 1 }, { transform: `translate(${dx}px, ${dy}px) scale(0.18)`, opacity: 0.15 }],
      { duration: tokenMs("--dur-ship-fly", 480), easing: "cubic-bezier(0.4, 0, 1, 1)", fill: "forwards" },
    );
    let ended = false;
    const end = () => { if (ended) return; ended = true; ghost.remove(); onArrive(); };
    a.onfinish = end;
    a.oncancel = end;
  }, hold);
}
