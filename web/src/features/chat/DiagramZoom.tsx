import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Modal } from "../../components/Modal";

/** Zoom steps: each press of − or + changes the size by this much. */
const STEP = 1.25;
const MIN = 0.25;
const MAX = 4;

/** The drawing's own width (from its viewBox), which mermaid otherwise caps to the message width. */
function naturalWidth(svg: SVGSVGElement): number {
  return svg.viewBox?.baseVal?.width || svg.getBoundingClientRect().width || 600;
}

/**
 * A diagram full size (diagrams.ts, a tap in Markdown): a scrollable area with − / Fit / + to zoom. It opens at the
 * drawing's real size, or fitted to the window when it is wider (but no smaller than 75%, so it stays readable on a phone).
 * `view` is the diagram's drawing box in the message (drawn and sanitized by drawDiagrams); when it is redrawn (the
 * theme changed), this copy follows.
 */
export function DiagramZoom({ view, onClose }: { view: HTMLElement; onClose: () => void }) {
  const area = useRef<HTMLDivElement>(null);
  const [svg, setSvg] = useState(() => view.querySelector("svg")?.outerHTML ?? "");
  useEffect(() => {
    const obs = new MutationObserver(() => {
      const next = view.querySelector("svg")?.outerHTML;
      if (next) setSvg(next);
    });
    obs.observe(view, { childList: true });
    return () => obs.disconnect();
  }, [view]);
  const [scale, setScale] = useState<number | null>(null);
  const [fit, setFit] = useState(1);

  // Measure once: what scale fits the area, and start at real size unless that is smaller than the area.
  useLayoutEffect(() => {
    const el = area.current;
    const s = el?.querySelector("svg");
    if (!el || !s) return;
    const width = el.clientWidth - 2 * parseFloat(getComputedStyle(el).paddingLeft || "0");
    const f = Math.min(MAX, Math.max(MIN, width / naturalWidth(s)));
    setFit(f);
    // A wide drawing on a narrow screen: no smaller than 75%, so its words stay readable (the area scrolls).
    setScale(f >= 1 ? 1 : Math.max(f, 0.75));
  }, [view]);

  useEffect(() => {
    const s = area.current?.querySelector("svg");
    if (!s || scale === null) return;
    s.style.maxWidth = "none";
    s.setAttribute("width", String(Math.round(naturalWidth(s) * scale)));
    s.removeAttribute("height");
  }, [scale, svg]);

  const zoom = (by: number) => setScale((s) => Math.min(MAX, Math.max(MIN, (s ?? 1) * by)));
  const pct = Math.round((scale ?? 1) * 100);
  return createPortal(
    // Clicks here must not reach what holds the message (a ticket description opens its editor on click).
    <div onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
      <Modal title="Diagram" onClose={onClose} wide className="diagram-modal" focusDialog>
        <div className="diagram-zoom-bar" role="toolbar" aria-label="Zoom">
          <button type="button" className="btn" onClick={() => zoom(1 / STEP)} disabled={(scale ?? 1) <= MIN} aria-label="Zoom out">−</button>
          <span className="diagram-zoom-pct" aria-live="polite">{pct}%</span>
          <button type="button" className="btn" onClick={() => zoom(STEP)} disabled={(scale ?? 1) >= MAX} aria-label="Zoom in">+</button>
          <button type="button" className="btn ghost" onClick={() => setScale(fit)}>Fit</button>
        </div>
        <div ref={area} className="diagram-zoom-area" dangerouslySetInnerHTML={{ __html: svg }} />
      </Modal>
    </div>,
    document.body,
  );
}
