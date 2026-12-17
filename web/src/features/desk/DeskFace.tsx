// A teammate's face with a state: the flat animal on its tile (the board's avatar artwork), one corner mark, and its
// AI's badge when that is another animal. Poses from 48px (poses.ts). 3D is only for the close-up desk. Decorative:
// the words next to it say the state; FaceStack takes a `label` for where no words do.
import { useId, type CSSProperties } from "react";
import { AvatarFace } from "../avatar/AvatarFace";
import { TileFill } from "../avatar/AvatarFrame";
import { aiBadgeSize } from "../avatar/avatarLook";
import { PlusIcon } from "../../components/icons";
import { badgeLook, POSE_FROM, type DeskMate, type DeskState } from "./desk";
import { poseMarkup } from "./poses";

/** Faces smaller than this get no corner mark, and no AI badge under BADGE_FROM: they would be specks. */
const MARK_FROM = 20, BADGE_FROM = 36;

export interface DeskFaceProps {
  mate: DeskMate;
  state?: DeskState;
  /** Square, in px. */
  size?: number;
  /** False leaves the AI badge out (it also hides by itself on small faces and when both animals are the same). */
  ai?: boolean;
  /** No blinking, dozing or spinning: board cards and long lists. */
  still?: boolean;
}

export function DeskFace({ mate, state = "plain", size = 40, ai = true, still = false }: DeskFaceProps) {
  const id = `dkg${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const badge = ai && size >= BADGE_FROM ? badgeLook(mate) : null;
  return (
    <span className={`av-ai-wrap dk-face${still ? " still" : ""}`} style={{ "--av": `${size}px` } as CSSProperties} aria-hidden="true">
      <svg className={`av${MOVES[state] ?? ""}`} width={size} height={size} viewBox="0 0 40 40" focusable="false">
        <TileFill tile={mate.look.tile} id={id} />
        {/* Fixed artwork built in poses.ts from the known animal and state only. */}
        <g dangerouslySetInnerHTML={{ __html: poseMarkup(mate.look.animal, state, size) }} />
        {size >= MARK_FROM && <Mark state={state} size={size} />}
      </svg>
      {badge && <span className="av-ai"><AvatarFace look={badge} size={aiBadgeSize(size)} flat /></span>}
    </span>
  );
}

/** The states whose head moves (styles.css .av.working, .av.dk-doze). */
const MOVES: Partial<Record<DeskState, string>> = { working: " working", resting: " dk-doze", choose: " dk-doze" };

/** The corner mark: a spinner, a clock, "!" or a check. The raised hand says "needs you" by itself from 48px. */
function Mark({ state, size }: { state: DeskState; size: number }) {
  const disc = (cls: string) => <><circle className="dk-m-ring" cx="32" cy="32" r="8.6" /><circle className={cls} cx="32" cy="32" r="7.2" /></>;
  switch (state) {
    case "working": return <g className="dk-mark">{disc("dk-m-work")}<circle className="bd" cx="32" cy="32" r="3.7" fill="none" stroke="#b0502f" strokeWidth="2" strokeDasharray="15 9" strokeLinecap="round" /></g>;
    case "resting": return <g className="dk-mark">{disc("dk-m-rest")}<g className="dk-m-rest-ink" strokeWidth="1.5" fill="none" strokeLinecap="round" strokeLinejoin="round"><circle cx="32" cy="32" r="4.2" /><path d="M32 29.6V32l1.8 1.2" /></g></g>;
    case "needs": case "choose":
      return size >= POSE_FROM ? null : <g className="dk-mark">{disc("dk-m-need")}<path className="dk-m-need-ink" d="M32 28.4v4.2M32 35.5v.1" strokeWidth="2.2" strokeLinecap="round" /></g>;
    case "done": return <g className="dk-mark">{disc("dk-m-done")}<path className="dk-m-done-ink" d="M28.6 32.2l2.4 2.4 4.4-4.8" strokeWidth="1.9" fill="none" strokeLinecap="round" strokeLinejoin="round" /></g>;
    default: return null;
  }
}

/** A free seat: a dashed circle with a plus, where a face would be. Decorative. */
export function EmptySeat({ size = 44 }: { size?: number }) {
  return <span className="dk-seat" style={{ "--av": `${size}px` } as CSSProperties} aria-hidden="true"><PlusIcon size={16} /></span>;
}

export interface FaceStackProps {
  mates: (DeskMate & { state?: DeskState })[];
  size?: number;
  /** Show at most this many, then "+2". */
  max?: number;
  still?: boolean;
  /** What the faces say to a screen reader ("@codex and @qa visiting"). Without it they are decorative. */
  label?: string;
}

/** Small faces in a row: overlapping, or side by side when one has a mark to show. */
export function FaceStack({ mates, size = 24, max = mates.length, still, label }: FaceStackProps) {
  const shown = mates.slice(0, max), more = mates.length - shown.length;
  const marked = shown.some((m) => m.state && m.state !== "plain");
  return (
    <span className={`dk-stack${marked ? " marked" : ""}`} {...(label ? { role: "img", "aria-label": label } : { "aria-hidden": true })}>
      {shown.map((m) => <DeskFace key={m.handle} mate={m} state={m.state} size={size} still={still} />)}
      {more > 0 && <span className="dk-more">+{more}</span>}
    </span>
  );
}
