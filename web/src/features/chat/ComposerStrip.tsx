import { ArrowDownIcon } from "../../components/icons";
import { LiveLine } from "./ConvTurn";

/**
 * The strip just above the message box (mockup C's two parts, drawn in B's style).
 *
 * DockedLive: while Claude works and its typing bubble is scrolled out of view, a slim 44px row with Claude's face and
 * the same live line ("Using the browser · step 18 · 5s"). A tap goes back to the bottom. It takes the place of the
 * floating jump-down button while Claude works.
 */
export function DockedLive({ action, meta, since, stalled, onTap }: {
  action: string;
  meta?: string;
  since?: string | null;
  stalled?: boolean;
  onTap: () => void;
}) {
  return (
    <button type="button" className={`dock-live${stalled ? " stalled" : ""}`} onClick={onTap}
      aria-label={`${action}. Jump to the latest`}>
      <span className="dock-live-line"><LiveLine action={action} meta={meta} since={since} stalled={stalled} fox quiet /></span>
      <ArrowDownIcon size={16} className="icon dock-live-down" />
    </button>
  );
}
