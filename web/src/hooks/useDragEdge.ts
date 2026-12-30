import { useEffect, useState, type KeyboardEvent, type PointerEvent } from "react";

/** One press of an arrow key, and with Shift. */
const STEP = 40, BIG_STEP = 120;

/**
 * The edge of a panel or column that changes its width: drag it, or ←/→ on it (Shift for bigger steps); a double click
 * resets it. Saved when the drag ends. The edge keeps the pointer, so a drag goes on over an iframe; a window that loses the
 * keyboard in the middle of one ends it, and the width stays as it was.
 */
export function useDragEdge({ width, widthAt, grows, fit, save }: {
  /** The width that shows without a drag. */
  width: number;
  /** The width that puts the edge under the pointer. */
  widthAt: (clientX: number) => number;
  /** The arrow key that makes it wider. */
  grows: "ArrowLeft" | "ArrowRight";
  /** The nearest width there is room for. */
  fit: (width: number) => number;
  /** null: back to the default. */
  save: (width: number | null) => void;
}) {
  const [drag, setDrag] = useState<number | null>(null);
  const dragging = drag !== null;
  const end = () => {
    if (drag === null) return;
    save(drag);
    setDrag(null);
  };
  useEffect(() => {
    if (!dragging) return;
    const stop = () => setDrag(null);
    window.addEventListener("blur", stop);
    return () => window.removeEventListener("blur", stop);
  }, [dragging]);
  return {
    width: drag ?? width,
    dragging,
    edge: {
      role: "separator", "aria-orientation": "vertical" as const, "aria-valuenow": drag ?? width, tabIndex: 0,
      onPointerDown: (e: PointerEvent) => {
        e.preventDefault();
        (e.target as HTMLElement).setPointerCapture(e.pointerId);
        setDrag(width);
      },
      onPointerMove: (e: PointerEvent) => { if (dragging) setDrag(fit(widthAt(e.clientX))); },
      onPointerUp: end,
      onPointerCancel: end,
      onDoubleClick: () => save(null),
      onKeyDown: (e: KeyboardEvent) => {
        if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
        e.preventDefault();
        const step = e.shiftKey ? BIG_STEP : STEP;
        save(fit(width + (e.key === grows ? step : -step)));
      },
    },
  };
}
