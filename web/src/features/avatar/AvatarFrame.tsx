// The parts round the animal, shared by every way of drawing it: the round tile behind it (TileFill) and the mood ring
// with the corner badge on top (MoodRing). SVG fragments in the 40x40 box; put them in an <svg class="av <mood>"> so
// the motion rules in styles.css (.av) reach them. AvatarFace.tsx draws the flat animal between the two; a drawing
// that renders the animal some other way (on a transparent background) can stack the same tile under it and the same
// ring and badge over it (AvatarTileSvg, AvatarOverlay).
import { watchFaceMotion } from "./faceMotion";
import { useEffect, useId, useRef } from "react";
import { tileOf } from "./animals";
import type { AvatarTile, FaceMood } from "./avatarLook";

/** The round tile: its colour as a gradient, and an edge on white (and on black in dark mode, where black would melt
 *  into the page: .av-edge-dark in styles.css; cream's warm edge follows the theme: .av-edge-cream). `id` must be
 *  unique on the page (useId). */
export function TileFill({ tile, id }: { tile: AvatarTile; id: string }) {
  const T = tileOf(tile);
  return (
    <>
      <defs>
        <linearGradient id={id} x1="0" y1="0" x2="1" y2="1"><stop offset="0" stopColor={T.a} /><stop offset="1" stopColor={T.b} /></linearGradient>
      </defs>
      <circle cx="20" cy="20" r="20" fill={`url(#${id})`} />
      {T.edge && <circle cx="20" cy="20" r="19.5" fill="none" stroke={T.edge} />}
      {tile === "black" && <circle className="av-edge-dark" cx="20" cy="20" r="19.5" fill="none" />}
      {tile === "cream" && <circle className="av-edge-cream" cx="20" cy="20" r="19.5" fill="none" />}
    </>
  );
}

/** The ring's colour per mood (none for idle, thinking and working). */
export const RING_COLORS: Partial<Record<FaceMood, string>> = { waiting: "#f0a020", done: "#3fbf7f", failed: "#ff5a4f" };

const badgeText = (t: string) => <text x="32" y="35.8" fontSize="11" fontWeight="700" textAnchor="middle" fill="#fff" fontFamily="sans-serif">{t}</text>;
const BADGE_BASE = <circle cx="32" cy="32" r="7.5" fill="#fff" stroke="#e2dfd6" />;

/** Turn the entire transparent layer about the badge centre so the browser can composite it. */
export function CornerSpinner({ desk = false }: { desk?: boolean }) {
  const ref = useRef<SVGSVGElement>(null);
  useEffect(() => ref.current ? watchFaceMotion(ref.current, "spin") : undefined, [desk]);
  return (
    <svg ref={ref} className={desk ? "bd" : "bd av-badge"} viewBox="0 0 40 40" aria-hidden="true" focusable="false">
      <circle cx="32" cy="32" r={desk ? 3.7 : 3.8} fill="none" stroke="#b0502f" strokeWidth={desk ? 2 : 1.9} strokeDasharray="15 9" strokeLinecap="round" />
    </svg>
  );
}

/** The corner badge that says the mood at a glance (none for idle). */
function Badge({ mood }: { mood: FaceMood }) {
  switch (mood) {
    case "thinking": return <>{BADGE_BASE}{[28.6, 32, 35.4].map((x, i) => <circle key={x} className={`dt d${i + 1}`} cx={x} cy="32" r="1.3" fill="#6b6862" />)}</>;
    case "working": return BADGE_BASE;
    case "waiting": return <g className="bp"><circle cx="32" cy="32" r="7.5" fill="#d98a00" />{badgeText("?")}</g>;
    case "done": return <><circle cx="32" cy="32" r="7.5" fill="#2a7046" /><path d="M28.4 32.2l2.5 2.5 4.6-5" stroke="#fff" strokeWidth="1.9" fill="none" strokeLinecap="round" strokeLinejoin="round" /></>;
    case "failed": return <><circle cx="32" cy="32" r="7.5" fill="#b3261e" />{badgeText("!")}</>;
    // Paused: a clock on the theme's warning colour (styles.css .av-clock), still: nothing moves while it waits.
    case "paused": return <g className="av-clock"><circle cx="32" cy="32" r="7.5" /><circle className="hand" cx="32" cy="32" r="4.4" fill="none" strokeWidth="1.5" /><path className="hand" d="M32 29.4V32l1.9 1.2" fill="none" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></g>;
    default: return null;
  }
}

/** The mood ring (amber waiting, green done, red failed) and, from 24px up, the corner badge (a clock when paused). */
export function MoodRing({ mood, size }: { mood: FaceMood; size: number }) {
  const ring = RING_COLORS[mood];
  return (
    <>
      {ring && <RingCircle mood={mood} className={`av-ring${mood === "waiting" ? " fade" : ""}`} />}
      {size >= 24 && <g className="av-badge"><Badge mood={mood} /></g>}
    </>
  );
}

function RingCircle({ mood, className }: { mood: FaceMood; className?: string }) {
  return <circle className={className} cx="20" cy="20" r="18.8" fill="none" stroke={RING_COLORS[mood]} strokeWidth="2.4" />;
}

/** The grey of a paused face: an SVG filter (CSS filters on shapes inside an <svg> don't work everywhere). Put it in
 *  the face's <svg> and point the tile and animal at it with filter="url(#id)". */
export function PausedFilter({ id }: { id: string }) {
  return <defs><filter id={id}><feColorMatrix type="saturate" values="0.15" /></filter></defs>;
}

/** The tile on its own, as a whole <svg> (a layer under an animal drawn some other way). */
export function AvatarTileSvg({ tile, size, className }: { tile: AvatarTile; size: number; className?: string }) {
  const id = `avt${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  return <svg className={className} width={size} height={size} viewBox="0 0 40 40" aria-hidden="true" focusable="false"><TileFill tile={tile} id={id} /></svg>;
}

/** The ring and badge on their own, over an animal drawn some other way (the 3D faces). Each is its own <svg>, and
 *  the waiting ring fades as a whole <svg>, so the browser can run that fade off the main thread (an animation on a
 *  shape inside an svg repaints it every frame). Put it in an element with class "av <mood>" for the motion rules. */
export function AvatarOverlay({ mood, size }: { mood: FaceMood; size: number }) {
  return (
    <>
      {RING_COLORS[mood] && (
        <svg className={`av3-ring${mood === "waiting" ? " fade" : ""}`} viewBox="0 0 40 40" aria-hidden="true" focusable="false"><RingCircle mood={mood} /></svg>
      )}
      {size >= 24 && mood !== "idle" && (
        <svg className="av3-badge" viewBox="0 0 40 40" aria-hidden="true" focusable="false"><g className="av-badge"><Badge mood={mood} /></g></svg>
      )}
      {size >= 24 && mood === "working" && <CornerSpinner />}
    </>
  );
}
