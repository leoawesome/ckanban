// The whole desk, close up: wall, wood, paws, nameplate, and the teammate's live 3D face behind it. For setup, a
// teammate's page and an empty desk. The flat face shows until the first 3D picture is drawn, while it rests (closed
// eyes are only drawn flat), under reduced motion, where 3D can't run, and on every close-up but the newest one.
import { useEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from "react";
import { tileOf } from "../avatar/animals";
import type { AvatarAnimal, AvatarMood } from "../avatar/avatarLook";
import { startEngine, useSupport3D } from "../avatar/face3d";
import { flatOnly } from "../avatar/face3dPlan";
import type { LiveView } from "../avatar/three/avatar3d";
import { PAWS, type DeskMate, type DeskState } from "./desk";
import { hasTurn, onTurn, takeTurn } from "./liveTurn";
import { poseMarkup } from "./poses";

export interface CloseUpDeskProps {
  /** Null: an empty desk. */
  mate: DeskMate | null;
  state?: DeskState;
  /** In px, or "100%" of its box; the face and the wood follow it. */
  height?: number | string;
  /** The nameplate. Left out: the teammate's plain name. Null: no plate. A field may go in it (setup). */
  plate?: ReactNode;
  /** The teammate has left or hasn't sat down yet: turning it off makes them pop up from behind the desk. */
  away?: boolean;
  /** Never 3D. */
  flat?: boolean;
  /** Extra things in the scene (setup's second AI looking in). */
  children?: ReactNode;
}

const MOOD: Record<DeskState, AvatarMood> = {
  plain: "idle", working: "working", resting: "idle", needs: "waiting", choose: "waiting", meeting: "idle", done: "done",
};
/** Names longer than this get smaller letters on the plate. */
const LONG_NAME = 16;

const reduceQuery = () => (typeof matchMedia === "function" ? matchMedia("(prefers-reduced-motion: reduce)") : null);
function useReducedMotion(): boolean {
  return useSyncExternalStore((f) => {
    const q = reduceQuery();
    q?.addEventListener("change", f);
    return () => q?.removeEventListener("change", f);
  }, () => !!reduceQuery()?.matches, () => true);
}

/** True while this desk may draw in 3D (it wants to, and it is the newest that does). */
function useLiveTurn(want: boolean): boolean {
  const [me] = useState(() => Symbol("desk"));
  useEffect(() => (want ? takeTurn(me) : undefined), [want, me]);
  return useSyncExternalStore(onTurn, () => want && hasTurn(me), () => false);
}

export function CloseUpDesk({ mate, state = "plain", height = 240, plate, away = false, flat = false, children }: CloseUpDeskProps) {
  const still = useReducedMotion();
  const support = useSupport3D();
  const live = useLiveTurn(!!mate && !flat && !still && !away && state !== "resting" && !flatOnly(support));
  const tile = tileOf(mate?.look.tile ?? "cream");
  const name = plate === undefined ? mate?.name ?? mate?.handle : plate;
  const paw = mate && { background: PAWS[mate.look.animal] };
  return (
    <div className={`dk-close ${state}${away ? " away" : ""}`} style={{ height } as CSSProperties}>
      <div className="dk-close-in">
        <div className="dk-wall" style={{ background: `linear-gradient(135deg, ${tile.a}, ${tile.b})` }} />
        {mate && <div className="dk-head" aria-hidden="true"><Head animal={mate.look.animal} state={state} live={live} /></div>}
        <div className="dk-wood" />
        {paw && <><i className="dk-paw l" style={paw} /><i className="dk-paw r" style={paw} /></>}
        {name != null && name !== false && <div className={`dk-plate${typeof name === "string" && name.length > LONG_NAME ? " long" : ""}`}>{name}</div>}
        {children}
      </div>
    </div>
  );
}

function Head({ animal, state, live }: { animal: AvatarAnimal; state: DeskState; live: boolean }) {
  const [drawn, setDrawn] = useState(false);
  return (
    <>
      {live && <LiveHead animal={animal} mood={MOOD[state]} onDrawn={setDrawn} />}
      {!(live && drawn) && (
        <svg className={`av${state === "resting" ? " dk-doze" : ""}`} viewBox="4 3 32 32" focusable="false">
          {/* Fixed artwork; a size under 48 is the plain head, without a laptop or a hand. */}
          <g dangerouslySetInnerHTML={{ __html: poseMarkup(animal, state === "resting" ? "resting" : "plain", 0) }} />
        </svg>
      )}
    </>
  );
}

/** The 3D face: the board's one shared 3D context draws into this canvas while it is on screen. */
function LiveHead({ animal, mood, onDrawn }: { animal: AvatarAnimal; mood: AvatarMood; onDrawn: (on: boolean) => void }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const view = useRef<LiveView | null>(null);
  const latest = useRef({ animal, mood });
  latest.current = { animal, mood };
  useEffect(() => {
    let dead = false;
    void startEngine().then((m) => {
      if (dead || !canvas.current) return;
      view.current = m?.liveView(canvas.current, latest.current) ?? null;
      onDrawn(!!view.current);
    });
    return () => {
      dead = true;
      view.current?.destroy();
      view.current = null;
      onDrawn(false);
    };
  }, [onDrawn]);
  useEffect(() => view.current?.set({ animal, mood }), [animal, mood]);
  return <canvas ref={canvas} />;
}
