// The desk's edge, which is the progress line: done steps green, the step on now blue (grey while resting, amber when
// the user must act), the rest wood. No steps: a plain wood edge, never an empty progress bar.
import { edgePieces, type EdgeKind } from "./desk";

export type { EdgeKind } from "./desk";

export interface DeskEdgeProps {
  /** How many steps the plan has (dropped ones left out); 0 or none: plain wood. */
  steps?: number;
  done?: number;
  kind?: EdgeKind;
  /** full: the strip's bottom line, full width. thin: under a board card's line. mini: a short one inside a row. */
  size?: "full" | "thin" | "mini";
  /** No pulsing: board cards and long lists. */
  still?: boolean;
}

export function DeskEdge({ steps = 0, done = 0, kind = "working", size = "full", still = false }: DeskEdgeProps) {
  const pieces = edgePieces(steps, done, size === "mini");
  const d = Math.min(Math.max(0, done), steps);
  return (
    <div className={`dk-edge ${kind} ${size}${still ? " still" : ""}`} {...(steps > 0 ? { role: "img", "aria-label": `${d} of ${steps} steps done` } : { "aria-hidden": true })}>
      {pieces.map((p, i) => <i key={i} className={p.kind} style={p.n > 1 ? { flexGrow: p.n } : undefined} />)}
    </div>
  );
}
