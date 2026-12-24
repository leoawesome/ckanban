// A picture that can be made bigger with a slider (100% = the whole picture), moved by scrolling or dragging. Used by
// the enlarged browser picture (features/ticket/LiveTabCard.tsx) and the photo viewer (PhotoViewer.tsx). The stage and
// the slider are two parts, so the viewer can put its own buttons between them.
import { useLayoutEffect, useRef, useState } from "react";
import { MAX_ZOOM, isTap, realZoom } from "../lib/photoSteps";

type Zoomer = ReturnType<typeof useZoom>;

export function useZoom() {
  const stage = useRef<HTMLDivElement>(null);
  const [zoom, setZoom] = useState(100);
  // The part of the picture (0 to 1 each way) that a zoom change puts in the middle.
  const centre = useRef({ x: 0.5, y: 0.5 });

  /** Zooms round what is in the middle now, or round `at` (a point on the screen). */
  function changeZoom(next: number, at?: { x: number; y: number }) {
    const el = stage.current, pic = el?.querySelector("img");
    if (el && pic) {
      const s = el.getBoundingClientRect(), p = pic.getBoundingClientRect();
      const { x, y } = at ?? { x: s.left + el.clientWidth / 2, y: s.top + el.clientHeight / 2 };
      centre.current = { x: (x - p.left) / p.width || 0, y: (y - p.top) / p.height || 0 };
    }
    setZoom(next);
  }

  // Only a zoom change moves the view: a new live frame keeps it.
  useLayoutEffect(() => {
    const el = stage.current, pic = el?.querySelector("img");
    if (!el || !pic) return;
    const s = el.getBoundingClientRect(), p = pic.getBoundingClientRect();
    el.scrollLeft += p.left - s.left + p.width * centre.current.x - el.clientWidth / 2;
    el.scrollTop += p.top - s.top + p.height * centre.current.y - el.clientHeight / 2;
  }, [zoom]);

  return { stage, zoom, changeZoom, reset: () => setZoom(100) };
}

/**
 * The picture in its scrolling stage. Without `photo` the stage takes the picture's shape and grows with the zoom.
 * With `photo` it fills the room it gets, and a tap on the picture switches between whole and its real size.
 */
export function ZoomStage({ zoomer, src, alt, label, className, imgClass, photo, onError }: {
  zoomer: Zoomer; src: string; alt: string; label: string; className: string; imgClass?: string; photo?: boolean; onError?: () => void;
}) {
  const { stage, zoom, changeZoom } = zoomer;
  const [loaded, setLoaded] = useState({ src: "", ratio: 1 });
  const { ratio } = loaded;
  // Another photo has another shape: until it has loaded, the style sheet fits it. A live frame has the last one's.
  const sized = !photo || loaded.src === src;
  const drag = useRef({ x: 0, y: 0 });
  const tap = useRef<{ x: number; y: number } | null>(null);

  return (
    <div ref={stage} className={className} tabIndex={photo ? undefined : 0} role="region" aria-label={label}
      style={photo ? undefined : { aspectRatio: ratio * 100 / zoom }}
      onPointerDown={e => {
        const onPicture = e.target !== e.currentTarget && e.button === 0;
        tap.current = onPicture && e.isPrimary ? { x: e.clientX, y: e.clientY } : null;
        if (zoom === 100 || e.pointerType === "touch" || !onPicture) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        drag.current = { x: e.clientX + e.currentTarget.scrollLeft, y: e.clientY + e.currentTarget.scrollTop };
      }}
      onPointerMove={e => {
        if (tap.current && !isTap(e.clientX - tap.current.x, e.clientY - tap.current.y)) tap.current = null;
        if (e.pointerType === "touch" || !e.currentTarget.hasPointerCapture(e.pointerId)) return;
        e.currentTarget.scrollLeft = drag.current.x - e.clientX;
        e.currentTarget.scrollTop = drag.current.y - e.clientY;
      }}
      onPointerCancel={() => { tap.current = null; }}
      onClick={photo ? e => {
        const pic = e.currentTarget.querySelector("img");
        if (!tap.current || !pic || !sized) return;
        tap.current = null;
        if (zoom > 100) return changeZoom(100);
        changeZoom(realZoom(pic.naturalWidth, pic.getBoundingClientRect().width), { x: e.clientX, y: e.clientY });
      } : undefined}>
      <img key={photo ? src : undefined} className={imgClass} draggable={false} alt={alt} src={src} onError={onError}
        onLoad={({ currentTarget: img }) => setLoaded({ src, ratio: img.naturalWidth / img.naturalHeight || 1 })}
        style={sized ? { width: `min(${zoom}cqw, ${zoom * ratio}cqh)`, cursor: zoom > 100 ? "grab" : undefined } : undefined} />
    </div>
  );
}

export function ZoomSlider({ zoomer: { zoom, changeZoom } }: { zoomer: Zoomer }) {
  return (
    <div className="zoom-bar">
      <input type="range" aria-label="Zoom" min={100} max={MAX_ZOOM} step={10} value={zoom}
        aria-valuetext={`${zoom}%`} onChange={e => changeZoom(e.currentTarget.valueAsNumber)} />
      <strong>{zoom}%</strong>
      <button className="btn" type="button" onClick={() => changeZoom(100)}>Fit</button>
    </div>
  );
}
