import { memo, useEffect, useId, useRef, type CSSProperties } from "react";
import { AvatarFace } from "../avatar/AvatarFace";
import { animalMarkup, tileOf } from "../avatar/animals";
import { usePicture } from "../avatar/face3d";
import { CLIPS } from "../avatar/three/clips";
import { badgeLook, type DeskMate, type DeskState } from "./desk";
import { Mark } from "./DeskFace";
import { Desktop, Letter, Paints, Room, Spark } from "./DeskRoom";
import { eyesClosed, FUR } from "./poses";

type Scene = { kind: "visit"; visitor: DeskMate } | { kind: "review"; specialists: readonly DeskMate[] } | { kind: "note" };
export interface MiniDeskProps {
  ticketId: string;
  mate: DeskMate;
  state: DeskState;
  small?: boolean;
  /** One live card delivery, separate from the looping scene. */
  onDelivered?: () => void;
  scene?: Scene;
  /** Supply only for a live change. A new event id starts a fresh movement, even for the same visitor. */
  eventId?: string | number;
  still?: boolean;
}

let mounted = 0;
function visibility() {
  document.documentElement.classList.toggle("md-hidden", document.hidden);
}

function useVisibility(small: boolean) {
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (++mounted === 1) {
      visibility();
      document.addEventListener("visibilitychange", visibility);
    }
    // Board cards already account for the drawer covering their column in cardMotion.
    const el = ref.current!;
    const observer = !small && typeof IntersectionObserver !== "undefined"
      ? new IntersectionObserver(([entry]) => el.toggleAttribute("data-still", !entry.isIntersecting)) : null;
    observer?.observe(el);
    return () => {
      observer?.disconnect();
      el.removeAttribute("data-still");
      if (--mounted === 0) {
        document.removeEventListener("visibilitychange", visibility);
        document.documentElement.classList.remove("md-hidden");
      }
    };
  }, [small]);
  return ref;
}

function phase(ticket: string) {
  let hash = 0;
  for (const c of ticket) hash = Math.imul(hash ^ c.charCodeAt(0), 16777619);
  return { "--md-phase": -(Math.abs(hash) % 4000) + "ms" } as CSSProperties;
}

// The idle strip already has a nearly closed blink at frame 27. Hold it for sleep.
// Mirror the default left-facing camera on the seated animal so it looks towards its guest.
function Head({ mate, width, right, smile, sleep, small }: { mate: DeskMate; width: number; right?: boolean; smile?: boolean; sleep?: boolean; small?: boolean }) {
  const animal = mate.look.animal;
  const size = Math.ceil(width * (small ? .32 : .7));
  const idle = usePicture(animal, "idle", size);
  const joy = usePicture(animal, "done", size, !!smile);
  function picture(expression: "awake" | "sleep" | "happy") {
    const happy = expression === "happy" && (!!joy || !idle), src = happy ? joy : idle;
    const frames = happy ? CLIPS.done.frames : CLIPS.idle.frames;
    const frame = happy ? frames - 1 : expression === "sleep" ? 27 : 0;
    if (src) return <image href={src} width={40 * frames} height="40" x={-40 * frame} preserveAspectRatio="none"/>;
    const art = expression === "sleep" ? eyesClosed(animal) : animalMarkup(animal, happy ? "done" : "idle");
    return <g dangerouslySetInnerHTML={{ __html: art }}/>;
  }
  return <g transform={right ? "scale(-1 1)" : undefined}>
    <svg x={-width/2} y={-width/2} width={width} height={width} viewBox="0 0 40 40" overflow="hidden">
      <g className="md-awake">{picture("awake")}</g>
      {sleep && <g className="md-sleep">{picture("sleep")}</g>}
      {smile && <g className="md-happy">{picture("happy")}</g>}
    </svg>
  </g>;
}

function Visitor({ visitor, id }: { visitor: DeskMate; id: string }) {
  const fur = FUR[visitor.look.animal];
  return <g transform="translate(188 80)">
    <g className="md-guest">
      <ellipse cy="30" rx="23" ry="30" fill={fur}/>
      <ellipse cy="32" rx="14" ry="23" fill="#fff0d8"/>
      <g transform="translate(18 23)">
        <g className="md-wave"><ellipse cy="10" rx="8" ry="18" fill={fur}/><ellipse cy="10" rx="8" ry="18" fill={`url(#${id}shade)`}/></g>
      </g>
      <g className="md-hello"><Head mate={visitor} width={86} smile/></g>
      <Spark x={35} y={-25} r={5}/>
    </g>
  </g>;
}

function Review({ specialists }: { specialists: readonly DeskMate[] }) {
  const pair = specialists.slice(0, 2);
  return <g transform="translate(181 51)">
    <g className="md-group">
      <rect x="-46" y="-28" width="93" height="57" rx="16" fill="#402f2330"/>
      <rect x="-46" y="-31" width="93" height="57" rx="16" fill="#fffdf6"/>
      <path d="M-32 21l-6 14 20-14" fill="#fffdf6"/>
      {pair.map((m, i) => <g key={i} transform={`translate(${pair.length === 1 ? 0 : i ? 20 : -21} -3)`}>
        <circle r="19" fill={tileOf(m.look.tile).a}/>
        <g className={i ? "md-listen" : "md-talk"}><Head mate={m} width={42} right={!i}/></g>
      </g>)}
      <path d="M-6 19h.1m6 0h.1m6 0h.1" stroke="#a77851" strokeWidth="3.3" strokeLinecap="round"/>
    </g>
  </g>;
}

export const MiniDesk = memo(function MiniDesk({ ticketId, mate, state, small = false, onDelivered, scene, eventId, still }: MiniDeskProps) {
  const id = "room" + useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const ref = useVisibility(small);
  const nap = state === "resting" || state === "choose";
  const detail = small || nap ? undefined : scene;
  const kind = nap ? "nap" : detail?.kind ?? (state === "working" ? "work" : "quiet");
  const live = !small && eventId != null;
  const animal = mate.look.animal, fur = FUR[animal], shade = `url(#${id}shade)`;
  const badge = !small && badgeLook(mate);
  const cx = small ? 97 : 93;
  const paw = animal === "fox" ? "#69402c" : fur;
  return <span aria-hidden="true" ref={ref} style={phase(ticketId)}
    className={`md-frame md-${kind}${small ? " md-small" : ""}${state === "working" ? " md-typing" : ""}${live ? " md-live" : ""}${still ? " md-still" : ""}`}>
    <svg key={JSON.stringify([ticketId, kind, live ? eventId : null])} viewBox="0 0 240 144" preserveAspectRatio="none" focusable="false">
      <Paints id={id} small={small} cool={["mint","sky","teal","forest","navy"].includes(mate.look.tile)}/>
      <Room id={id} small={small} visitor={detail?.kind === "visit"}/>
      <g transform={`translate(${cx} 112)`}>
        {animal === "fox" && <g className="md-tail">
          <path d="M-30 4Q-70 12 -70 -15Q-72 -28 -84 -27Q-54 -54 -40 -29Q-32 -12 -20 0Z" fill={fur}/>
          <path d="M-84 -27Q-66 -43 -52 -37L-57 -31L-53 -27L-61 -23L-60 -17L-69 -14Q-72 -27 -84 -27" fill="#fff0d8"/>
        </g>}
        <ellipse rx="32" ry="36" fill={fur}/><ellipse rx="32" ry="36" fill={shade}/><ellipse rx="20" ry="26" fill="#ffe9cb"/>
      </g>
      {detail?.kind === "visit" && <Visitor visitor={detail.visitor} id={id}/>}
      <g transform={`translate(${cx} ${small ? 62 : 65})`}>
        <g className="md-breath"><g className="md-lead"><Head mate={mate} width={small ? 158 : 122} small={small} sleep={nap || live} right smile={live && ["work","visit","note"].includes(kind)}/></g></g>
      </g>
      <rect className="md-night" width="240" height="121" fill="#32375b24"/>
      <g className="md-drift"><path className="md-night" transform={small ? "translate(145 52) scale(1.5)" : "translate(133 60) rotate(-11)"} d="M0 0h7l-7 7h7M12 -12h7l-7 7h7" stroke="#fff8d7" strokeWidth="2.3" fill="none"/></g>
      {detail?.kind === "review" && <Review specialists={detail.specialists}/>}
      <Desktop id={id} small={small}/>
      {[-24, 6].map(dx => <g key={dx} transform={`translate(${cx+dx} 111) rotate(${dx < 0 ? -11 : 11})`}>
        <ellipse cy="2" rx="11" ry="6" fill="#51270a35"/>
        <g className={dx < 0 ? "md-left" : "md-right"}>
          <ellipse rx="10" ry="7.5" fill={paw}/><ellipse rx="10" ry="7.5" fill={shade}/>
          <path d="M-4 2l.5 2M0 2l.5 2" stroke="#32171866" strokeWidth="1.2"/>
        </g>
      </g>)}
      <g transform={small ? "translate(144 120) scale(1.18 1.12)" : "translate(138 120)"}>
        <g className="md-lid">
          <rect x="-31" y="-37" width="63" height="36" rx="4" fill={`url(#${id}screen)`} stroke="#d3dbe0" strokeWidth="1.6"/>
          <Spark x={0} y={-18} r={5}/><Spark x={5} y={-23} r={1.7}/>
        </g>
        <rect x="-44" y="-2" width="76" height="5" rx="2" fill="#626f7a"/>
        <rect x="-44" y="-2" width="76" height="2.4" rx="1" fill="#d3dbe0"/>
      </g>
      {detail?.kind === "note" && <Letter/>}
      {live && kind === "work" && <g className="md-glint"><Spark x={143} y={31} r={8}/><Spark x={151} y={42} r={4}/></g>}
      <g transform={small ? "translate(145 52) scale(2.2)" : "translate(170 76) scale(1.65)"}><Mark state={state}/></g>
    </svg>
    {small && onDelivered && <svg className="md-card-letter" viewBox="0 0 240 144" preserveAspectRatio="none" focusable="false" onAnimationEnd={onDelivered}>
      <Letter/>
    </svg>}
    {badge && <span className="av-ai"><AvatarFace look={badge} size={18} flat/></span>}
  </span>;
});
