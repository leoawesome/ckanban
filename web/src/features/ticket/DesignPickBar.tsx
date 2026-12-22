import { CheckIcon, ChevronLeftIcon, ChevronRightIcon } from "../../components/icons";

/**
 * Under a mockup previewed from a questions form (the Outputs reader and MockupViewer): flip through that question's
 * mockups and pick the shown one. Without `onFlip` there are no arrows and no count.
 */
export function DesignPickBar({ at, count, onFlip, picked, label = "Use this design", title, disabled, onUse }: {
  at: number;
  count: number;
  onFlip?: (by: number) => void;
  /** The shown one is picked: the button says "Picked". */
  picked: boolean;
  label?: string;
  title?: string;
  disabled?: boolean;
  onUse: () => void;
}) {
  return (
    <div className="output-pickbar">
      {onFlip && <>
        <button type="button" className="btn output-flip" onClick={() => onFlip(-1)} disabled={count < 2} aria-label="Previous design"><ChevronLeftIcon size={16} /></button>
        <span className="muted small output-flip-count">{at + 1} of {count}</span>
        <button type="button" className="btn output-flip" onClick={() => onFlip(1)} disabled={count < 2} aria-label="Next design"><ChevronRightIcon size={16} /></button>
      </>}
      <button type="button" className={`btn output-use ${picked ? "picked" : "primary"}`} onClick={onUse} disabled={disabled} title={title}>
        {picked ? <><CheckIcon size={14} /> Picked</> : label}
      </button>
    </div>
  );
}
